import { z } from 'zod';
import type { ModelRouter } from '../router/models.js';
import type { Scope } from '../router/network.js';
import type { Store } from '../memory/store.js';
import type { Config } from '../shared/config.js';
import { PiiVault } from '../router/pii.js';
import { PartialChannelDelivery, retryChannelSend, withChannelAbort, type ChannelAdapter, type ChannelPayload } from './types.js';

export const pointerNotice = '🔒 这次请求涉及私密内容。请在本地 Web 控制台查看处理结果。';
const summaries = {
  lookup: '已在本地查阅资料并整理答复。',
  edit: '已在本地更新工作区文档，详情可在 Web 控制台查看。',
  analysis: '已在本地分析资料并整理要点。',
  other: '已在本地处理请求，详情可在 Web 控制台查看。',
};

export class ChannelEgressGate {
  constructor(private store: Store, private router: ModelRouter, private config: Config) {}

  async send(adapter: ChannelAdapter, scope: Scope, payload: ChannelPayload, summarySource?: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    let mode = 'full';
    if (scope.privacy === 'STRICT_LOCAL') {
      const policy = this.config.confirm_strict_local_egress ? this.config.strict_local_channel_egress : 'pointer_only';
      const original = payload;
      payload = { text: pointerNotice };
      mode = 'redacted_pointer';
      if ('text' in original && summarySource && policy === 'summary_only') {
        try {
          const timeout = AbortSignal.timeout(12_000);
          const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
          const result = await withChannelAbort(deadline, () => this.router.generate(scope, {
            signal: deadline, purpose: 'summary', tools: {}, maxOutputTokens: 25, onText() {},
            messages: [
              { role: 'system', text: '为下列本地操作生成脱敏摘要类型。只输出 lookup、edit、analysis 或 other 中的一个英文词。禁止复述任何日期、数字、姓名、标识或内容。' },
              { role: 'user', text: summarySource.slice(0, 4000) },
            ],
          }));
          const key = z.enum(['lookup', 'edit', 'analysis', 'other']).parse(result.text.trim());
          payload = { text: '[🔒 私密摘要外发审计]\n' + summaries[key] };
          mode = 'summary_only';
        } catch { /* 摘要不可用时保留本地查看提示。 */ }
      } else if ('text' in original && summarySource && policy === 'allow_full') {
        payload = { text: '[🔒 私密全文外发审计]\n' + original.text };
        mode = 'allow_full';
      }
    } else if (scope.privacy === 'SENSITIVE') {
      payload = new PiiVault().transform(payload);
      mode = 'masked_sensitive';
    }
    signal?.throwIfAborted();
    const host = adapter.channel === 'telegram' ? 'api.telegram.org' : 'open.feishu.cn';
    const bytes = Buffer.byteLength(JSON.stringify(payload));
    const timeout = AbortSignal.timeout(12_000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try { await retryChannelSend(() => adapter.send(payload, deadline), deadline); }
    catch (error) {
      const delivered = error instanceof PartialChannelDelivery ? error.deliveredBytes : 0;
      if (this.store.db.open) this.store.audit(scope.turn, 'channel_im', host, scope.privacy,
        delivered, false, delivered ? 'send_partial' : 'send_failed');
      throw error;
    }
    if (this.store.db.open) this.store.audit(scope.turn, 'channel_im', host, scope.privacy, bytes, false, mode);
  }
}
