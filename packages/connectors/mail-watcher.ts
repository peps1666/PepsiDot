import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ImapFlow, type MessageStructureObject, type FetchMessageObject } from 'imapflow';
import type { MailAccount } from '../shared/config.js';
import type { Store } from '../memory/store.js';
import type { OutboundNetworkAuditor } from '../router/network.js';
import { bodyLimit, mailPrivacy, parsePart, type MailDigestEngine } from './mail-digest.js';

export type MailClient = Pick<ImapFlow,'connect'|'close'|'on'|'mailboxOpen'|'status'|'noop'|'fetchAll'|'fetchOne'|'usable'>;
export type MailClientFactory = (account: MailAccount, credential: string) => MailClient;
const credentialEnv = (account: MailAccount) => (account.access_token_env ?? account.password_env)!;
export function imapClient(account: MailAccount, credential: string, tls?: { ca: Buffer }): MailClient {
  return new ImapFlow({
    host:account.host, port:account.port, secure:true, auth:{ user:account.username,
      ...(account.access_token_env ? { accessToken:credential } : { pass:credential }) },
    tls, logger:false, autoIdleDelay:100, maxIdleTime:240_000, missingIdleCommand:'NOOP', connectionTimeout:8_000,
    greetingTimeout:8_000, socketTimeout:310_000,
  });
}

export async function probeMail(account: MailAccount, makeClient = imapClient, signal = AbortSignal.timeout(12_000)) {
  const credential = process.env[credentialEnv(account)];
  if (!credential) return { status:'error', detail:'缺少环境变量 ' + credentialEnv(account) };
  const client = makeClient(account,credential);
  const close = () => client.close();
  client.on('error', close);
  signal.addEventListener('abort',close,{ once:true });
  try {
    signal.throwIfAborted();
    await client.connect();
    for (const folder of account.folders) await client.mailboxOpen(folder,{ readOnly:true });
    return { status:'connected', detail:'登录成功，监听目录可只读打开' };
  } catch { return { status:'error', detail:'IMAP 登录、TLS 或目录探测失败' }; }
  finally { signal.removeEventListener('abort',close); close(); }
}

type Watermark = { uidvalidity: string; last_uid: number; last_sync_at: number; last_error: string | null };
export type DigestRow = { id:string; account_id:string; folder:string; from_addr:string; subject:string; received_at:number;
  privacy_level:MailAccount['privacy']; is_valuable:number; urgency:'low'|'normal'|'urgent'; category:string;
  title:string; summary_json:string; action_items_json:string; linked_session:string|null };
export type MailBatch = (account: MailAccount, rows: DigestRow[], commit: () => void) => Promise<void>;

function parts(node: MessageStructureObject | undefined): MessageStructureObject[] {
  if (!node) return [];
  if (node.disposition?.toLowerCase() === 'attachment' || !node.type.startsWith('multipart/')) return [node];
  return node.childNodes?.flatMap(parts) ?? [];
}
const filename = (part: MessageStructureObject) => part.dispositionParameters?.filename ?? part.parameters?.name;
const stableId = (folder: string, validity: string, uid: number) =>
  'uid:' + createHash('sha256').update(JSON.stringify([folder,validity,uid])).digest('hex');

export class MailWatcher {
  private readonly stop = new AbortController();
  private readonly workers: MailFolder[];
  private reportedMissingCredential = false;
  constructor(readonly account: MailAccount, store: Store, digest: MailDigestEngine, deliver: MailBatch,
    readonly audit: OutboundNetworkAuditor, readonly makeClient: MailClientFactory = imapClient) {
    this.workers = account.folders.map(folder => new MailFolder(this,folder,store,digest,deliver,this.stop.signal));
  }
  start() { this.workers.forEach(worker => worker.start()); }
  async close() {
    this.stop.abort();
    await Promise.allSettled(this.workers.map(worker => worker.running));
  }
  status() { return this.workers.map(worker => worker.status()); }
  test() {
    this.audit.mailImap(this.account.host,this.account.port,mailPrivacy(this.account.privacy),!process.env[credentialEnv(this.account)]);
    return probeMail(this.account,this.makeClient,this.stop.signal.aborted ? this.stop.signal :
      AbortSignal.any([this.stop.signal,AbortSignal.timeout(12_000)]));
  }
  auditConnection(credential: string | undefined) {
    if (credential || !this.reportedMissingCredential) {
      this.audit.mailImap(this.account.host, this.account.port, mailPrivacy(this.account.privacy), !credential);
    }
    this.reportedMissingCredential = !credential;
  }
  async sync() { return Promise.all(this.workers.map(worker => worker.sync())); }
}

class MailFolder {
  running?: Promise<void>;
  private client?: MailClient;
  private active?: Promise<void>;
  private dirty = false;
  private phase = 'configured';
  private error?: string;
  private backoff?: AbortController;

  constructor(private watch: MailWatcher, private folder: string, private store: Store, private digest: MailDigestEngine,
    private deliver: MailBatch, private signal: AbortSignal) {}

  private get account() { return this.watch.account; }
  private watermark() {
    return this.store.db.prepare<[string,string],Watermark>(
      'SELECT * FROM mail_watermarks WHERE account_id=? AND folder=?').get(this.account.id,this.folder);
  }
  status() {
    const mark = this.watermark();
    return { folder:this.folder, status:this.phase, lastSyncAt:mark?.last_sync_at, error:this.error ?? mark?.last_error };
  }
  start() { this.running ??= this.run(); }

  async sync() {
    if (!process.env[credentialEnv(this.account)] || this.signal.aborted) return this.status();
    this.start();
    const needsConnection = !this.client?.usable || this.phase === 'connecting';
    const interrupted = this.backoff;
    interrupted?.abort();
    const until = Date.now()+12_000;
    while ((!this.client?.usable || this.phase === 'connecting') && !this.signal.aborted && Date.now() < until) {
      if (this.phase === 'backoff' && this.backoff !== interrupted) return this.status();
      await delay(100, undefined, { signal: this.signal }).catch(() => {});
    }
    if (!this.signal.aborted && this.client?.usable && this.phase !== 'connecting') {
      // The reconnect already scans the mailbox. A second scan would hide any
      // errors from that scan before the manual sync returns its status.
      const pending = this.active ?? (needsConnection ? undefined : this.request());
      await pending?.catch(() => {});
    }
    return this.status();
  }

  private request() {
    this.dirty = true;
    if (!this.active) {
      this.active = this.scanLoop().finally(() => { this.active = undefined; });
    }
    return this.active;
  }

  private async scanLoop() {
    try {
      while (this.dirty && this.client?.usable && !this.signal.aborted) {
        this.dirty = false;
        this.phase = 'syncing';
        await this.scan(this.client);
        this.phase = 'idle';
        this.error = undefined;
      }
    } catch (error) {
      if (!this.signal.aborted) this.recordError('IMAP 增量同步或摘要失败，正在重试');
      this.client?.close();
      throw error;
    }
  }

  private recordError(message: string) {
    this.error = message;
    this.store.db.prepare('UPDATE mail_watermarks SET last_error=? WHERE account_id=? AND folder=?')
      .run(message,this.account.id,this.folder);
  }

  private async run() {
    let wait = 1_000;
    while (!this.signal.aborted) {
      this.phase = 'connecting';
      const account = this.account;
      const credential = process.env[credentialEnv(account)];
      this.watch.auditConnection(credential);
      if (!credential) {
        this.phase = 'error';
        this.recordError('缺少环境变量 ' + credentialEnv(account));
      } else {
        const client = this.client = this.watch.makeClient(account,credential);
        const close = () => client.close();
        let ready = false;
        const closed = new Promise<void>(resolve => client.on('close',resolve));
        client.on('error',close);
        client.on('exists',() => { if (ready) void this.request().catch(() => {}); });
        this.signal.addEventListener('abort',close,{ once:true });
        let poll: ReturnType<typeof setInterval> | undefined;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        try {
          await client.connect();
          this.signal.throwIfAborted();
          await client.mailboxOpen(this.folder,{ readOnly:true });
          ready = true;
          this.error = undefined;
          await this.request();
          wait = 1_000;
          poll = setInterval(() => void this.request().catch(() => {}),account.poll_fallback_minutes * 60_000).unref();
          heartbeat = setInterval(() => void client.noop().catch(close),240_000).unref();
          await closed;
          if (!this.signal.aborted && !this.error) this.recordError('IMAP 连接已断开');
        } catch {
          if (!this.signal.aborted && !this.error) this.recordError('IMAP 登录、TLS 或目录连接失败');
        } finally {
          clearInterval(poll);
          clearInterval(heartbeat);
          this.signal.removeEventListener('abort',close);
          ready = false;
          close();
          await this.active?.catch(() => {});
          this.client = undefined;
        }
        this.phase = 'backoff';
      }
      if (this.signal.aborted) break;
      const backoff = this.backoff = new AbortController();
      await delay(wait,undefined,{ signal:AbortSignal.any([this.signal,backoff.signal]), ref:false }).catch(() => {});
      this.backoff = undefined;
      wait = Math.min(60_000,wait * 2);
    }
    this.phase = 'stopped';
  }

  private async scan(client: MailClient) {
    const account = this.account;
    const db = this.store.db;
    const status = await client.status(this.folder,{ uidNext:true,uidValidity:true });
    if (!status || !status.uidNext || status.uidValidity === undefined) throw new Error('服务器缺少 UID 水位');
    const validity = String(status.uidValidity);
    const upper = status.uidNext-1;
    const previous = this.watermark();
    const reset = previous && previous.uidvalidity !== validity;
    if (reset) console.warn('PepsiDot 邮箱 UIDVALIDITY 已变化，重新建立水位',account.id,this.folder);
    const write = (uid: number, error: string | null = null) => db.prepare(`INSERT INTO mail_watermarks VALUES(?,?,?,?,?,?)
      ON CONFLICT(account_id,folder) DO UPDATE SET last_uid=excluded.last_uid,uidvalidity=excluded.uidvalidity,
      last_sync_at=excluded.last_sync_at,last_error=excluded.last_error`).run(account.id,this.folder,validity,uid,Date.now(),error);
    let scanned = 0;
    let ingestError: string | null = null;
    if (!previous || reset) {
      write(upper,reset ? 'UIDVALIDITY 变化，已重置水位' : null);
    } else if (upper > previous.last_uid) {
      const batchSize = 50;
      for (let first = previous.last_uid + 1; first <= upper; first += batchSize) {
        this.signal.throwIfAborted();
        const last = Math.min(first + batchSize - 1, upper);
        const batch = await client.fetchAll(first + ':' + last,
          { uid:true,envelope:true,internalDate:true,bodyStructure:true,headers:['list-unsubscribe'] },{ uid:true });
        batch.sort((a,b) => a.uid-b.uid);
        for (const item of batch) {
          this.signal.throwIfAborted();
          if (item.uid < first || item.uid > last) continue;
          scanned++;
          try { await this.ingest(client,item,validity); }
          catch (error) {
            if (this.signal.aborted || !client.usable || (error as NodeJS.ErrnoException | undefined)?.code?.startsWith('SQLITE_')) throw error;
            ingestError = '邮件 UID ' + item.uid + ' 无法解析或生成摘要，已跳过';
          }
          write(item.uid, ingestError);
        }
        write(last, ingestError);
      }
    } else {
      write(previous.last_uid);
    }
    await this.flush(scanned);
  }

  private async ingest(client: MailClient, item: FetchMessageObject, validity: string) {
    const { account } = this;
    const db = this.store.db;
    const mailId = item.envelope?.messageId?.trim().slice(0,998) || stableId(this.folder,validity,item.uid);
    if (db.prepare(`SELECT 1 FROM mail_events WHERE account_id=? AND
      (message_id=? OR (folder=? AND uidvalidity=? AND uid=?))`).get(account.id,mailId,this.folder,validity,item.uid)) return;
    const nodes = parts(item.bodyStructure);
    const texts = nodes.filter(node => node.disposition?.toLowerCase() !== 'attachment' && !filename(node));
    const part = texts.find(node => node.type === 'text/plain') ?? texts.find(node => node.type === 'text/html');
    let body = '';
    if (part) {
      const response = await client.fetchOne(String(item.uid),
        { bodyParts:[{ key:part.part ?? 'TEXT',start:0,maxLength:bodyLimit * 2 }] },{ uid:true });
      const source = response && response.bodyParts?.values().next().value;
      if (source) body = await parsePart(part,source);
    }
    const from = item.envelope?.from?.[0]?.address?.slice(0,320) ?? '';
    const subject = item.envelope?.subject?.slice(0,500) ?? '';
    const summary = await this.digest.generate(account,{ from, subject, body,
      listUnsubscribe:/^list-unsubscribe:/im.test(item.headers?.toString() ?? ''),
      attachments:nodes.filter(node => filename(node)).map(node => filename(node)!.slice(0,200) + ' (' + (node.size ?? 0) + ' B)').slice(0,20),
    },AbortSignal.any([this.signal,AbortSignal.timeout(45_000)]));
    this.signal.throwIfAborted();
    const received = new Date(item.internalDate ?? item.envelope?.date ?? Date.now()).getTime();
    db.prepare(`INSERT OR IGNORE INTO mail_events(id,account_id,folder,uid,uidvalidity,message_id,from_addr,subject,received_at,
      privacy_level,is_valuable,urgency,category,title,summary_json,action_items_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(),account.id,this.folder,item.uid,validity,mailId,summary.from,
      summary.subject,Number.isFinite(received) ? received : Date.now(),summary.privacy_level,Number(summary.is_valuable),
      summary.urgency,summary.category,summary.title,JSON.stringify(summary.summary),JSON.stringify(summary.action_items),Date.now());
  }

  private async flush(batchSize: number) {
    const db = this.store.db;
    const rows = db.prepare<[string,string],DigestRow>(`SELECT * FROM mail_events WHERE account_id=? AND folder=?
      AND is_valuable=1 AND notified=0 ORDER BY received_at,uid`).all(this.account.id,this.folder);
    if (!rows.length) return;
    const groups = Math.max(batchSize,rows.length) > this.account.digest_batch_threshold ? [rows] : rows.map(row => [row]);
    const mark = db.prepare('UPDATE mail_events SET notified=1 WHERE id=?');
    for (const group of groups) await this.deliver(this.account,group,() => group.forEach(row => mark.run(row.id)));
  }
}
