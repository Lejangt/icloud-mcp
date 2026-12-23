/**
 * Error types shared by config, secrets, policy and the iCloud clients, plus
 * the redaction of secret values.
 *
 * None of these errors ever carries a secret value, request headers or a full
 * URL. Messages are meant to be shown to the agent and the user.
 */

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export class SecretError extends Error {
  override name = 'SecretError';
}

/** Which service an ICloudError comes from, used for messages and audit records. */
export type ICloudService = 'caldav' | 'carddav' | 'dav' | 'imap' | 'smtp' | 'policy' | 'account';

export type ICloudErrorCode =
  | 'auth'
  | 'connection'
  | 'timeout'
  | 'tls'
  | 'too-large'
  | 'redirect'
  | 'not-allowed'
  | 'not-found'
  | 'forbidden'
  | 'changed'
  | 'conflict'
  | 'protocol'
  | 'server'
  | 'read-only'
  | 'unavailable'
  | 'rate-limited'
  | 'invalid';

export interface ICloudErrorInit {
  service: ICloudService;
  code: ICloudErrorCode;
  /** HTTP status when the error comes from an HTTP response. */
  status?: number;
}

/**
 * Error of an iCloud operation. The message is already scrubbed and safe to
 * show, `code` lets callers react without parsing text.
 */
export class ICloudError extends Error {
  override name = 'ICloudError';
  readonly service: ICloudService;
  readonly code: ICloudErrorCode;
  readonly status?: number;

  constructor(message: string, init: ICloudErrorInit) {
    super(redactSecrets(message));
    this.service = init.service;
    this.code = init.code;
    if (init.status !== undefined) this.status = init.status;
  }
}

/** An update or delete hit a changed object (HTTP 412 on If-Match or If-None-Match). */
export class ChangedMeanwhileError extends ICloudError {
  override name = 'ChangedMeanwhileError';
  constructor(service: ICloudService, what = 'The object') {
    super(`${what} was changed meanwhile (precondition failed), read it again and retry.`, {
      service,
      code: 'changed',
      status: 412,
    });
  }
}

/** A call the policy refuses (allowlist, read-only, profile). Nothing was sent to iCloud. */
export class PolicyError extends ICloudError {
  override name = 'PolicyError';
  constructor(message: string, code: ICloudErrorCode = 'not-allowed') {
    super(message, { service: 'policy', code });
  }
}

/*
 * Errors a tool raised before anything left the machine. The framework
 * gives the outbound rate limit slot of a failed call back only for these
 * (src/server/registry.ts, ToolDef.handler), every other failure may have
 * sent something and keeps the slot. A WeakSet instead of a property or a
 * class, so neither a library nor a server message can mark an error.
 */
const notSentErrors = new WeakSet<object>();

/**
 * Marks `err` as raised before anything was sent and returns it:
 * `throw markNotSent(new PolicyError('attachment outside uploadDirs'))`.
 */
export function markNotSent<E extends Error>(err: E): E {
  notSentErrors.add(err);
  return err;
}

/** True for an error marked with markNotSent. */
export function isNotSent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && notSentErrors.has(err);
}

/*
 * Every resolved secret is registered here so that any text leaving the
 * process (tool output, error messages, logs, audit records) can be scrubbed
 * as a last line of defence. Values shorter than 4 characters are not
 * registered because replacing them would mangle ordinary text without
 * protecting anything real.
 */
const knownSecrets = new Set<string>();
const MIN_REDACT_LENGTH = 4;

export const REDACTED = '[REDACTED]';

export function registerSecret(value: string): void {
  if (value.length >= MIN_REDACT_LENGTH) knownSecrets.add(value);
}

/** For tests. */
export function clearRegisteredSecrets(): void {
  knownSecrets.clear();
}

/**
 * Removes every registered secret and every value in `extra` from `text`.
 * Longer values are replaced first so a secret that contains another one is
 * removed completely. An app-specific password is also removed without its
 * dashes, the form Apple accepts as well.
 */
export function redactSecrets(text: string, extra: Iterable<string> = []): string {
  const values = new Set<string>();
  for (const value of [...knownSecrets, ...extra]) {
    if (value.length < MIN_REDACT_LENGTH) continue;
    values.add(value);
    const compact = value.replace(/-/g, '');
    if (compact.length >= MIN_REDACT_LENGTH) values.add(compact);
  }
  if (values.size === 0 || text.length === 0) return text;
  let out = text;
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    if (out.includes(value)) out = out.split(value).join(REDACTED);
  }
  return out;
}

/** Strips control characters (except newline and tab) and limits the length. */
export function cleanMessage(text: string, maxLength = 500): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}...` : cleaned;
}

/**
 * Message of a library error, scrubbed of known secrets and `extra`, without
 * control characters and cut to `maxLength`. Use it for every error text that
 * comes from IMAP, SMTP or HTTP libraries, because they may quote protocol
 * lines that carry credentials.
 */
export function scrubErrorMessage(err: unknown, extra: Iterable<string> = [], maxLength = 300) {
  const raw =
    err instanceof Error
      ? err.message || err.name
      : typeof err === 'string'
        ? err
        : 'unknown error';
  return cleanMessage(redactSecrets(raw, extra), maxLength);
}

/** Codes of Node, imapflow and nodemailer errors, shown as they are: names, never data. */
const LIBRARY_CODE = /^[A-Za-z][A-Za-z_]{1,39}$/;

/**
 * The kind and a fixed text of an error of the socket layer or a mail
 * library, by its code alone, so a DNS failure does not read as a server
 * error. The code is shown when it looks like a name. Undefined without a
 * code.
 */
export function libraryFailure(code: unknown): { code: ICloudErrorCode; text: string } | undefined {
  if (typeof code !== 'string' || code === '') return undefined;
  const shown = LIBRARY_CODE.test(code) ? ` (${code})` : '';
  const kind = ((): ICloudErrorCode => {
    // Errors of the mail protocol itself, raised on an answer of the server.
    if (/^E(PROTOCOL|MESSAGE|ENVELOPE|AUTH)$/.test(code)) return 'protocol';
    if (/TIMEOUT$|^ETIMEDOUT$/i.test(code)) return 'timeout';
    if (code === 'ETHROTTLE') return 'rate-limited';
    if (code === 'LiteralTooLarge') return 'too-large';
    if (/^ERR_SSL_|^ERR_TLS_|^ETLS$|^EREQUIRETLS$/.test(code)) return 'tls';
    if (
      /^EAI_|^ENOTFOUND$|^EDNS$|^NoConnection$|^Closed|^EConnection|^ECONN|^ESOCKET$|^EPIPE$|^E(HOST|NET)(UNREACH|DOWN)$/.test(
        code,
      )
    ) {
      return 'connection';
    }
    return /^E[A-Z]+$/.test(code) ? 'connection' : 'protocol';
  })();
  const text = {
    timeout: 'timed out',
    'rate-limited': 'the server limits the request rate, try again later',
    'too-large': 'the request is too large for the server',
    tls: 'the TLS connection failed',
    connection: 'the connection failed',
  }[kind as string];
  return { code: kind, text: `${text ?? 'the server answered with an error'}${shown}` };
}

/** `https://host[:port]` of a URL, the only part of a URL that error messages show. */
export function originOf(url: URL | string): string {
  try {
    const parsed = typeof url === 'string' ? new URL(url) : url;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '(invalid URL)';
  }
}
