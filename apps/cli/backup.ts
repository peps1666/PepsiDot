import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { appendFile, chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import Database from 'better-sqlite3';
import { load } from 'sqlite-vec';
import * as tar from 'tar';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { configSchema, type Config } from '../../packages/shared/config.js';
import { version } from '../../packages/shared/protocol.js';

export { version };
const schemaVersion = 5;
const maxArchiveEntries = 100_000;
const maxArchiveBytes = 10 * 1024 ** 3;
const magic = Buffer.from('PEPSIDOT1\0');
const portable = ['config.yaml','SOUL.md','USER.md','HEARTBEAT.md','skills','workspace',
  'data/snapshots','data/trash','data/transcripts'];
const database = 'data/pepsidot.db';
const manifestName = 'manifest.json';
const manifestSchema = z.object({
  pepsidot_version: z.string(), schema_version: z.number().int(),
  checksums: z.record(z.string(),z.string().regex(/^[a-f0-9]{64}$/)),
  env_vars: z.array(z.string()),
});

export function environmentNames(config: Config) {
  const candidates = [config.cloud, ...Object.values(config.slots)
    .flatMap(slot => slot ? [slot.primary,...slot.fallback] : [])];
  return [...new Set([
    ...candidates.flatMap(model => model && 'key_env' in model ? [model.key_env] : []),
    config.local_llm.provider === 'openai_compatible' ? config.local_llm.api_key_env : undefined,
    config.local_embedding.provider === 'openai_compatible' ? config.local_embedding.api_key_env : undefined,
    config.channels.telegram?.token_env, config.channels.feishu?.app_secret_env,
    ...Object.values(config.webhooks).map(hook=>hook.secret_env),
    ...config.mail.accounts.map(account => account.password_env ?? account.access_token_env),
  ].filter((name):name is string => !!name))].sort();
}

export function hostPaths(config: Config) {
  return [
    ...config.vaults.map(mount => ({ name:'Vault '+mount.id,path:mount.path })),
    ...Object.entries(config.commands).map(([id,command])=>({name:'命令 '+id,path:command.executable})),
    ...config.mcp.flatMap(server=>server.command && server.transport === 'stdio' ?
      [{name:'MCP '+server.name,path:server.command}] : []),
  ];
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
async function exists(path: string) {
  try { await lstat(path); return true; }
  catch (error) { if (absent(error)) return false; throw error; }
}

function inside(root: string, candidate: string) {
  const rel = relative(root,candidate);
  return rel === '' || (!isAbsolute(rel) && !/^\.\.(?:[/\\]|$)/.test(rel));
}

async function copyAssets(source: string, target: string, excluded: string[]) {
  if (!await exists(source)) return;
  const info = await lstat(source);
  if (info.isSymbolicLink() || excluded.some(root => inside(root,source))) return;
  if (info.isDirectory()) {
    await mkdir(target,{recursive:true});
    for (const name of await readdir(source)) await copyAssets(join(source,name),join(target,name),excluded);
  } else if (info.isFile()) {
    await mkdir(dirname(target),{recursive:true});
    await copyFile(source,target);
  }
}

async function walk(root: string, rel = ''): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(join(root,rel),{withFileTypes:true})) {
    const path = rel ? rel + '/' + entry.name : entry.name;
    if (entry.isDirectory()) files.push(...await walk(root,path));
    else if (entry.isFile()) files.push(path);
  }
  return files.sort();
}

async function checksums(root: string) {
  const result: Record<string,string> = Object.create(null);
  for (const path of await walk(root)) {
    if (path === manifestName) continue;
    const hash = createHash('sha256');
    for await (const block of createReadStream(join(root,path))) hash.update(block);
    result[path] = hash.digest('hex');
  }
  return result;
}

async function pack(input: string, output: string, password?: string) {
  if (password === undefined) return copyFile(input,output);
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const header = Buffer.concat([magic,salt,nonce]);
  const cipher = createCipheriv('aes-256-gcm',scryptSync(password,salt,32),nonce);
  cipher.setAAD(header);
  await writeFile(output,header,{mode:0o600});
  await pipeline(createReadStream(input),cipher,createWriteStream(output,{flags:'a'}));
  await appendFile(output,cipher.getAuthTag());
}

async function unpack(input: string, output: string, password?: string) {
  const fd = await open(input,'r');
  const header = Buffer.alloc(magic.length+28);
  const tag = Buffer.alloc(16);
  let size = 0;
  try {
    size = (await fd.stat()).size;
    await fd.read(header,0,header.length,0);
    if (!header.subarray(0,magic.length).equals(magic)) return input;
    if (!password) throw new Error('此备份需要口令');
    if (size <= header.length+tag.length) throw new Error('加密备份已截断');
    await fd.read(tag,0,tag.length,size-tag.length);
  } finally { await fd.close(); }
  const salt = header.subarray(magic.length,magic.length+16);
  const nonce = header.subarray(magic.length+16);
  const decipher = createDecipheriv('aes-256-gcm',scryptSync(password!,salt,32),nonce);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  try {
    await pipeline(createReadStream(input,{start:header.length,end:size-17}),
      decipher,createWriteStream(output,{mode:0o600}));
  } catch { throw new Error('无法解密备份，口令错误或备份已损坏'); }
  return output;
}

export async function exportBackup(home: string, destination: string, password?: string) {
  const output = resolve(destination);
  const scratch = await mkdtemp(join(dirname(output),'.pepsidot-export-'));
  try {
    const root = await realpath(home);
    const raw = parse(await readFile(join(root,'config.yaml'),'utf8')) ?? {};
    const config = configSchema.parse(raw);
    const files = join(scratch,'files');
    const snapshot = join(files,database);
    await mkdir(dirname(snapshot),{recursive:true});
    const db = new Database(join(root,database),{readonly:true,fileMustExist:true,timeout:5000});
    let schema: number;
    try {
      load(db);
      schema = Number(db.pragma('user_version',{simple:true}));
      db.prepare('VACUUM INTO ?').run(snapshot);
    } finally { db.close(); }
    const workspace = resolve(root,config.workspace);
    const excluded = await Promise.all(config.vaults.map(async vault =>
      await realpath(vault.path).catch(()=>vault.path)));
    excluded.push(await realpath(scratch), join(await realpath(dirname(output)), basename(output)));
    for (const path of portable) {
      if (path === 'config.yaml') continue;
      const source = path === 'workspace' ? workspace : join(root,path);
      const canonical = await realpath(source).catch(()=>source);
      const boundaries = path === 'workspace' ?
        [...excluded,join(root,'data'),join(root,'logs'),join(root,'skills')] : excluded;
      await copyAssets(canonical,join(files,path),boundaries);
    }
    await copyFile(join(root,'config.yaml'),join(files,'config.yaml'));
    await writeFile(join(files,manifestName),JSON.stringify({
      pepsidot_version:version,schema_version:schema,checksums:await checksums(files),
      env_vars:environmentNames(config),
    },null,2));
    const archive = join(scratch,'archive.tgz');
    await tar.c({cwd:files,gzip:true,file:archive,portable:true},await readdir(files));
    const finished = join(scratch,'backup');
    await pack(archive,finished,password);
    await chmod(finished, 0o600);
    try {
      await copyFile(finished,output,constants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('目标备份已存在');
      throw error;
    }
    return output;
  } finally { await rm(scratch,{recursive:true,force:true}); }
}

export async function restoreBackup(home: string, archive: string, password?: string) {
  const target = resolve(home);
  const lockPath = join(target,'data','gateway.lock');
  if (await exists(lockPath)) {
    const lock = new Database(lockPath,{timeout:100});
    try { lock.exec('BEGIN EXCLUSIVE'); }
    catch { throw new Error('目标网关正在运行，请先停止'); }
    finally { lock.close(); }
  }
  if (await exists(target) && (await readdir(target)).length) throw new Error('恢复目标必须是空数据目录');
  await mkdir(dirname(target),{recursive:true});
  const scratch = await mkdtemp(join(dirname(target),'.pepsidot-restore-'));
  try {
    const files = join(scratch,'files');
    await mkdir(files,{mode:0o700});
    const source = await unpack(resolve(archive),join(scratch,'archive.tgz'),password);
    const archiveStream = createReadStream(source);
    const rejectEntry = (message: string) => { archiveStream.destroy(new Error(message)); return false; };
    let count = 0;
    let bytes = 0;
    await pipeline(archiveStream, tar.x({cwd:files,strict:true,chmod:false,filter:(path,entry)=>{
      if (!('type' in entry)) return rejectEntry('备份含无效文件项');
      count++;
      bytes += entry.size;
      if (count > maxArchiveEntries || bytes > maxArchiveBytes) return rejectEntry('备份解压超出数量或大小限制');
      const name = path.replace(/\/$/,'');
      const allowed = [...portable,database,manifestName].some(root => name === root || name.startsWith(root+'/'));
      if (name !== 'data' && !allowed || name.startsWith('/') || /[:\\]|(?:^|\/)\.\.(?:\/|$)/.test(name) ||
        !['Directory','File','OldFile'].includes(entry.type) || name === 'data' && entry.type !== 'Directory') {
        return rejectEntry('备份含非法路径或文件类型');
      }
      entry.mode = entry.type === 'Directory' ? 0o700 : 0o600;
      return true;
    }}));
    const manifest = manifestSchema.parse(JSON.parse(await readFile(join(files,manifestName),'utf8')));
    const actual = await checksums(files);
    if (Object.keys(actual).length !== Object.keys(manifest.checksums).length ||
      Object.entries(actual).some(([path,value])=>manifest.checksums[path] !== value) || !actual[database]) {
      throw new Error('备份 SHA-256 校验失败');
    }
    if (manifest.schema_version < 1 || manifest.schema_version > schemaVersion) throw new Error('暂不支持备份的 SQLite schema');
    const db = new Database(join(files,database),{readonly:true,fileMustExist:true});
    try {
      load(db);
      if (Number(db.pragma('user_version',{simple:true})) !== manifest.schema_version ||
        db.pragma('quick_check',{simple:true}) !== 'ok') throw new Error('SQLite 快照校验失败');
    } finally { db.close(); }
    const configPath = join(files,'config.yaml');
    const raw = parse(await readFile(configPath,'utf8')) ?? {};
    const config = configSchema.parse(raw);
    const priorWorkspace = config.workspace === 'workspace' ? undefined : config.workspace;
    if (priorWorkspace) await writeFile(configPath,stringify({...raw,workspace:'workspace'}));
    await chmod(configPath, 0o600);
    await rm(join(files,manifestName));
    if (await exists(target)) await rmdir(target);
    await rename(files,target);
    const missingEnv = manifest.env_vars.filter(name=>!process.env[name]);
    const missingPaths = (await Promise.all(hostPaths(config).map(async entry =>
      isAbsolute(entry.path) && await exists(entry.path) ? undefined : entry))).filter(Boolean);
    return { missingEnv,missingPaths,priorWorkspace };
  } finally { await rm(scratch,{recursive:true,force:true}); }
}
