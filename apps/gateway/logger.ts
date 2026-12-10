import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PiiVault } from '../../packages/router/pii.js';

export const gatewayLogArchives = 3;
const defaultMaxBytes = 5 * 1024 * 1024;
export type LogLevel = 'info' | 'warn' | 'error';
export type LogEntry = { at: string; level: LogLevel; message: string; details?: unknown[] };
export const gatewayLogPath = (home: string) => join(home, 'logs', 'gateway.jsonl');

const credential = /^(?:authorization|password|passphrase|secret|token|api[-_ ]?key|.*_(?:TOKEN|PASSWORD|SECRET|API_KEY))$/i;
const credentialName = String.raw`\w+_(?:API_KEY|TOKEN|PASSWORD|SECRET)|api[-_ ]?key|token|password|passphrase|secret`;
const contextualCredential = new RegExp(String.raw`(\b(?:authorization['"]?\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?|(?:Bearer|Basic)\s+|(?:${credentialName})['"]?\s*[:=]\s*)|--(?:${credentialName})\s+)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s'",;]+)`, 'gi');

function ignoreMissing(error: unknown) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

export function redactLogText(text: string, vault = new PiiVault()) {
  return vault.mask(text).replace(contextualCredential, '$1[REDACTED]');
}

function redact(value: unknown) {
  const vault = new PiiVault();
  const mask = (text: string) => redactLogText(text, vault);
  const seen = new WeakSet<object>();
  const visit = (item: unknown, key: string, depth: number, cause?: { remaining: number }): unknown => {
    if (cause && cause.remaining-- <= 0) return '[Truncated]';
    if (credential.test(key)) return '[REDACTED]';
    if (typeof item === 'string') {
      const safe = mask(item);
      return key === 'stack' || cause ? safe.slice(0, 4096) : safe;
    }
    if (typeof item === 'number' || typeof item === 'bigint') {
      const original = String(item);
      const safe = mask(original);
      return typeof item === 'bigint' || safe !== original ? safe : item;
    }
    if (!item || typeof item !== 'object') return item;
    if (seen.has(item)) return '[Circular]';
    if (depth > 16) return '[Truncated]';
    seen.add(item);
    if (item instanceof Error) {
      return {
        name: visit(item.name, 'name', depth + 1, cause),
        message: visit(item.message, 'message', depth + 1, cause),
        stack: visit(item.stack, 'stack', depth + 1, cause),
        ...(item.cause !== undefined && { cause: visit(item.cause, 'cause', depth + 1, cause ?? { remaining: 48 }) }),
      };
    }
    if (Array.isArray(item)) {
      return (cause ? item.slice(0, 16) : item).map(value => visit(value, '', depth + 1, cause));
    }
    const entries = Object.entries(item);
    return Object.fromEntries((cause ? entries.slice(0, 16) : entries).map(([key, value]) => [
      mask(key), visit(value, key, depth + 1, cause ?? (key === 'cause' ? { remaining: 48 } : undefined)),
    ]));
  };
  return visit(value, '', 0);
}

export async function readGatewayLogs(home: string, { limit, level, query }: {
  limit: number; level?: LogLevel; query?: string;
}): Promise<LogEntry[]> {
  const path = gatewayLogPath(home);
  const entries: LogEntry[] = [];
  const match = query?.toLowerCase();
  for (let archive = 0; archive <= gatewayLogArchives && entries.length < limit; archive++) {
    let contents: string;
    try { contents = await readFile(archive === 0 ? path : `${path}.${archive}`, 'utf8'); }
    catch (error) { ignoreMissing(error); continue; }
    const lines = contents.split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0 && entries.length < limit; index--) {
      let entry: Partial<LogEntry> | null;
      try { entry = JSON.parse(lines[index]); }
      catch { continue; }
      if (!entry || typeof entry.message !== 'string' || typeof entry.at !== 'string' ||
        (entry.level !== 'info' && entry.level !== 'warn' && entry.level !== 'error') ||
        (level && entry.level !== level)) continue;
      const safe = redact({ at: entry.at, level: entry.level, message: entry.message,
        ...(Array.isArray(entry.details) && { details: entry.details }) }) as LogEntry;
      if (!match || safe.message.toLowerCase().includes(match) ||
        (safe.details && JSON.stringify(safe.details).toLowerCase().includes(match))) entries.push(safe);
    }
  }
  return entries.reverse();
}

export function createFileLogger(home: string, maxBytes = defaultMaxBytes) {
  const directory = join(home, 'logs');
  const path = gatewayLogPath(home);
  return {
    write(level: LogLevel, message: string, ...details: unknown[]) {
      const line = JSON.stringify(redact({ at: new Date().toISOString(), level, message, ...(details.length && { details }) })) + '\n';
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) {
        for (let index = gatewayLogArchives; index > 0; index--) {
          try { renameSync(index === 1 ? path : `${path}.${index - 1}`, `${path}.${index}`); }
          catch (error) { ignoreMissing(error); }
        }
      }
      appendFileSync(path, line, { mode: 0o600 });
    },
  };
}

export function installFileLogger(home: string) {
  const logger = createFileLogger(home);
  const record = (level: LogLevel, message: string, ...details: unknown[]) => {
    try { logger.write(level, message, ...details); }
    catch { /* Logging must not interrupt the gateway or prevent console output. */ }
  };
  for (const level of ['warn', 'error'] as const) {
    const original = console[level];
    console[level] = (...args: unknown[]) => {
      const [first, ...rest] = args;
      if (typeof first === 'string') record(level, first, ...rest);
      else record(level, level, ...args);
      original.apply(console, args);
    };
  }
  // On the worker's default Node settings this also observes fatal unhandled rejections.
  process.on('uncaughtExceptionMonitor', (error, origin) => record('error', origin, error));
  return record;
}
