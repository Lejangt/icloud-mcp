import path from 'node:path';
import type { LoadedSettings } from '../config/load.js';
import { defaultConfigDir, expandHome } from '../config/paths.js';
import { type AuditLog, createFileAuditLog, noopAuditLog } from './audit.js';

/**
 * The audit log of the settings: none when audit.enabled is false,
 * otherwise a file at audit.path, by default audit.jsonl next to the
 * settings file (in env-only mode in the default config directory).
 */
export function openAuditLog(
  loaded: Pick<LoadedSettings, 'settings' | 'path'>,
  options: { log?: (message: string) => void; env?: NodeJS.ProcessEnv } = {},
): AuditLog {
  const audit = loaded.settings.audit;
  if (!audit.enabled) return noopAuditLog;
  const dir =
    loaded.path !== undefined
      ? path.dirname(loaded.path)
      : defaultConfigDir(options.env !== undefined ? { env: options.env } : {});
  const file =
    audit.path !== undefined ? path.resolve(expandHome(audit.path)) : path.join(dir, 'audit.jsonl');
  return createFileAuditLog({
    path: file,
    maxBytes: audit.maxBytes,
    keep: audit.keep,
    ...(options.log ? { log: options.log } : {}),
  });
}
