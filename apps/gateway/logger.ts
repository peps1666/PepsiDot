import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PiiVault } from '../../packages/router/pii.js';

export const gatewayLogArchives = 3;
const defaultMaxBytes = 5 * 1024 * 1024;
export type LogLevel = 'info' | 'warn' | 'error';
export type LogEntry = { at: string; level: LogLevel; message: string; details?: unknown[] };
export const gatewayLogPath = (home: string) => join(home, 'logs', 'gateway.jsonl');

const credential = /^(?:authorization|password|passphrase|secret|token|api[-_ ]?key|.*_(?:TOKEN|PASSWORD|SECRET|API_KEY))$/i;
const contextualCredential = /(\bBearer\s+|\b(?:\w+_(?:API_KEY|TOKEN|PASSWORD|SECRET)|api[-_ ]?key|token|password|passphrase|secret)\s*[:=]\s*['"]?)[^\s'",;]+/gi;

function ignoreMissing(error: unknown) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

export function createFileLogger(home: string, maxBytes = defaultMaxBytes) {
  const directory = join(home, 'logs');
  const path = gatewayLogPath(home);
  return {
    write(level: LogLevel, message: string, ...details: unknown[]) {
      const vault = new PiiVault();
      const mask = (value: string) => vault.mask(value).replace(contextualCredential, '$1[REDACTED]');
      const seen = new WeakSet<object>();
      const line = JSON.stringify({ at: new Date().toISOString(), level, message, ...(details.length && { details }) },
        (key, value: unknown) => {
          if (credential.test(key)) return '[REDACTED]';
          if (typeof value === 'string') {
            const masked = mask(value);
            return key === 'stack' ? masked.slice(0, 4096) : masked;
          }
          if (typeof value === 'number' || typeof value === 'bigint') {
            const masked = mask(String(value));
            return typeof value === 'bigint' || masked !== String(value) ? masked : value;
          }
          if (value && typeof value === 'object') {
            if (seen.has(value)) return '[Circular]';
            seen.add(value);
            if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
            if (!Array.isArray(value)) {
              return Object.fromEntries(Object.entries(value).map(([key, value]) => [mask(key), value]));
            }
          }
          return value;
        }) + '\n';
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
