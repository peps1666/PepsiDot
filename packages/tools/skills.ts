import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import type { Privacy } from '../shared/protocol.js';
import { atomicWrite, FILE_LIMIT } from './workspace.js';
import { define } from './tools.js';

const nameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/);
const metadata = z.strictObject({
  name: nameSchema, description: z.string().trim().min(1).max(300),
  privacy_floor: z.enum(['PUBLIC','SENSITIVE','STRICT_LOCAL']),
  requires_network: z.boolean().default(false),
});
const draft = metadata.extend({ body: z.string().trim().min(1).max(16_000) });
type Draft = z.infer<typeof draft>;
const seeds = [
  ['morning-briefing', '整理晨间简报', '读取当天工作区里的日程和待办，输出今日安排、到期事项、需要本人处理的问题。可用日历或邮件 MCP 时补充相关信息。'],
  ['article-archiver', '归档文章与阅读笔记', '读取用户提供的本地文章或公开链接。整理标题、来源、摘要及三条要点，经用户指定存放位置后写入 Markdown。联网不可用时仅整理现有本地资料。'],
  ['git-weekly-report', '汇总一周项目进展', '读取工作区内的提交导出或项目日志，也可使用已启用的 Git MCP。按进展、阻塞、下周计划写周报。'],
  ['workspace-organizer', '盘点并整理工作区', '枚举工作区并归类，先列出拟整理的文件，再按用户授权写入索引。涉及删除时提交逐项审批。'],
  ['deep-research', '整理问题、证据与结论', '从本地资料开始，按问题、证据、结论整理。可联网时补充公开来源。标注事实和推断。'],
] as const;
const builtinNames = new Set<string>(seeds.map(([name]) => name));

function statOptional(path: string) {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function readMarkdown(path: string) {
  const stat = statOptional(path);
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > FILE_LIMIT) {
    throw new Error('技能需要 512 KiB 以内的普通 Markdown 文件');
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.nlink !== 1 || current.size > FILE_LIMIT ||
      current.dev !== stat.dev || current.ino !== stat.ino || !lstatSync(path).isFile()) {
      throw new Error('技能文件已变化');
    }
    const raw = readFileSync(fd);
    if (raw.length > FILE_LIMIT) throw new Error('技能超过 512 KiB');
    return { text: raw.toString('utf8'), updatedAt: current.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

function writeMarkdown(input: Draft) {
  const { body, ...header } = input;
  return '---\n' + stringify(header) + '---\n\n' + body + '\n';
}

export class Skills {
  constructor(private root: string) {
    mkdirSync(this.root, { recursive: true });
    if (!lstatSync(this.root).isDirectory()) throw new Error('技能根目录必须为本地目录');
    for (const [name, description, body] of seeds) {
      if (!statOptional(join(this.root, name))) this.write({ name, description, body,
        requires_network: false, privacy_floor: 'PUBLIC' });
    }
  }

  private path(name: string) {
    if (!lstatSync(this.root).isDirectory()) throw new Error('技能根目录必须为本地目录');
    const folder = join(this.root, nameSchema.parse(name));
    const path = join(folder, 'SKILL.md');
    const dir = statOptional(folder);
    if (dir && !dir.isDirectory()) throw new Error('技能目录只能包含本地 Markdown 文件');
    const file = statOptional(path);
    if (file && !file.isFile()) throw new Error('技能目录只能包含本地 Markdown 文件');
    return path;
  }

  get(name: string) {
    const raw = readMarkdown(this.path(name));
    if (!raw) return;
    const match = raw.text.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]+?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)/);
    if (!match) throw new Error('技能缺少 Frontmatter');
    const info = metadata.parse(parse(match[1]));
    if (info.name !== name) throw new Error('技能名与目录不一致');
    return { ...info, body: match[2].trim(), builtin: builtinNames.has(name), updatedAt: raw.updatedAt };
  }

  list() {
    return readdirSync(this.root, { withFileTypes: true }).flatMap(entry => {
      if (!entry.isDirectory()) return [];
      try {
        const skill = this.get(entry.name);
        if (!skill) return [];
        const { body, ...info } = skill;
        return [info];
      } catch { return []; }
    }).sort((left, right) => left.name < right.name ? -1 : Number(left.name > right.name));
  }

  catalog(privacy: Privacy) {
    return this.list().flatMap(({ name, description, requires_network }) =>
      requires_network && privacy === 'STRICT_LOCAL' ? [] : [{ name, description }]);
  }

  save(input: unknown) {
    const chosen = draft.parse(input);
    this.write(chosen);
    return this.get(chosen.name)!;
  }

  delete(name: string): boolean {
    if (builtinNames.has(name)) throw new Error('不能删除内置技能');
    const folder = dirname(this.path(name));
    if (!statOptional(folder)) return false;
    rmSync(folder, { recursive: true });
    return true;
  }

  private write(input: Draft) {
    const path = this.path(input.name);
    mkdirSync(join(this.root, input.name), { recursive: true });
    this.path(input.name);
    atomicWrite(path, writeMarkdown(input), () => { this.path(input.name); });
  }

  tools() {
    const save = define('经人工审批保存声明式 SKILL.md，审批时展示 Diff', draft, 'L2', true,
      (input, meta) => {
        if (input.privacy_floor === 'STRICT_LOCAL') meta.taint();
        if (input.privacy_floor === 'SENSITIVE') meta.sensitive?.();
        this.write(input);
        return '已保存技能 ' + input.name;
      });
    save.privateTarget = input => input.privacy_floor === 'STRICT_LOCAL';
    save.approvalInput = (input, meta) => {
      const chosen = draft.parse(input);
      const path = this.path(chosen.name);
      const before = readMarkdown(path)?.text ?? '';
      return {
        name: chosen.name, privacy_floor: chosen.privacy_floor,
        diff: createTwoFilesPatch('SKILL.md', 'SKILL.md', before, writeMarkdown(chosen), '', ''),
        ...(meta?.untrusted?.() && { warning: '此回合含不可信网页或 Webhook 内容，请核查技能 Diff。' }),
      };
    };
    return {
      skill_save: save,
      activate_skill: define('按需加载技能全文，校验技能隐私', z.strictObject({ name: nameSchema }), 'L0', true,
        ({ name }, meta) => {
          const skill = this.get(name);
          if (!skill) throw new Error('技能不存在');
          if (skill.requires_network && (meta.scope.privacy === 'STRICT_LOCAL' || skill.privacy_floor === 'STRICT_LOCAL' || meta.localOnly)) {
            throw new Error('当前回合无法开启依赖联网的技能');
          }
          if (skill.privacy_floor === 'STRICT_LOCAL') meta.taint();
          if (skill.privacy_floor === 'SENSITIVE') meta.sensitive?.();
          meta.activateSkill?.(name, skill.body);
          return '已启用技能 ' + name;
        }),
    };
  }
}
