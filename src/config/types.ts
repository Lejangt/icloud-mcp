import type { SecretRef } from '../secrets/types.js';
import type { ToolPreset } from './preset.js';

/*
 * Output types of the settings schema (src/config/schema.ts), the contract
 * of docs/architecture.md, section "Settings file". A compile time check in
 * schema.ts keeps both in sync.
 */

export type ConfirmMode = 'auto' | 'always' | 'never';

export const TOOL_LEVELS = ['off', 'ask', 'allow'] as const;
export type ToolLevel = (typeof TOOL_LEVELS)[number];
/** Entry of a tool under `categories`. `false` is `off`, `true` is on with the preset (src/config/levels.ts). */
export type ToolSwitch = boolean | ToolLevel;

export type SmtpSecurity = 'starttls' | 'tls';

export interface AccountEndpoints {
  /** CalDAV server, default https://caldav.icloud.com */
  caldavUrl?: string;
  /** CardDAV server, default https://contacts.icloud.com */
  carddavUrl?: string;
  /** IMAP server with implicit TLS, default imap.mail.me.com:993 */
  imap?: { host: string; port: number };
  /** SMTP server, default smtp.mail.me.com:587 with STARTTLS required */
  smtp?: { host: string; port: number; security: SmtpSecurity };
  /** Extra CalDAV and CardDAV hosts (`host` or `host:port`) that redirects and hrefs may use. */
  allowHosts: string[];
  /** Extra CA certificate (PEM) trusted next to the system CAs. */
  tls: { caFile?: string };
}

export interface AccessLists {
  /** Glob patterns, see src/policy/glob.ts. */
  read: string[];
  write: string[];
}

export interface MailSettings {
  /** iCloud Mail address, defaults to appleId for icloud.com, me.com and mac.com. */
  address?: string;
  /** Allowed From addresses, default [address]. */
  senders?: string[];
  /** Allowed recipients of outbound mail and invitations, glob patterns. */
  recipients: string[];
  /** Append a copy of sent mail to the Sent mailbox. */
  saveToSent: boolean;
  /** IMAP and SMTP login name when it differs from the mail address. */
  imapUser?: string;
}

export interface AccountSettings {
  description?: string;
  /** Apple ID, used for CalDAV and CardDAV. */
  appleId: string;
  /** Where the app-specific password lives. Never the password itself. */
  password: SecretRef;
  /** Per account, can only tighten the global value. */
  readOnly: boolean;
  calendars: AccessLists;
  mailboxes: AccessLists;
  mail: MailSettings;
  timeoutSeconds: number;
  /** Other servers, for tests or self hosted CalDAV, CardDAV, IMAP and SMTP. */
  endpoints?: AccountEndpoints;
}

export interface AttachmentSettings {
  downloadDir: string;
  /** Empty: outbound attachments are refused. */
  uploadDirs: string[];
  maxDownloadBytes: number;
  maxUploadBytes: number;
  keepDangerousExtensions: boolean;
}

export interface SafetySettings {
  untrustedContent: {
    stripInvisible: boolean;
    removeHiddenHtml: boolean;
    detectInjection: boolean;
    maxBodyChars: number;
  };
  outbound: {
    confirm: ConfirmMode;
    confirmAfterUntrustedContent: boolean;
    maxPerHour: number;
    maxRecipients: number;
    flagUnknownRecipients: boolean;
  };
  /**
   * Stored drafts (icloud_draft_create, icloud_draft_update) per account
   * and sliding hour, by count and by bytes of the stored messages.
   */
  drafts: {
    maxPerHour: number;
    maxBytesPerHour: number;
  };
}

export interface AuditSettings {
  enabled: boolean;
  level: 'all' | 'changes';
  /** Default: audit.jsonl next to the settings file. */
  path?: string;
  maxBytes: number;
  keep: number;
}

export interface LimitSettings {
  maxOutputChars: number;
  maxResponseBytes: number;
  maxItems: number;
}

export interface HttpToken {
  /** `sha256:` plus 64 lower case hex digits. */
  hash: string;
  /** Profile name, absent means `default` (the base settings). */
  profile?: string;
  /** Last valid day, YYYY-MM-DD. */
  expires?: string;
}

/** Built in OAuth 2.1 authorization server for one owner, docs/architecture.md, "OAuth". */
export interface OAuthSettings {
  enabled: boolean;
  /** Origin the clients see, for example https://icloud.example.com. Issuer and base of the resource. */
  publicUrl?: string;
  /** Profile of every OAuth access token, `default` means the base settings. */
  profile: string;
  accessTokenMinutes: number;
  /** A grant ends when it is not refreshed for this many days. */
  refreshIdleDays: number;
  /** A grant ends this many days after the consent at the latest. */
  refreshMaxDays: number;
  /** Allowed redirect URIs of every client, see src/server/oauth/redirects.ts. */
  redirectUris: string[];
  /**
   * `closed`: no dynamic client registration, only confidential clients
   * created on the setup page or with a client code. `open`: public clients
   * register themselves (RFC 7591).
   */
  registration: 'closed' | 'open';
  /**
   * Approval page: a call that needs a confirmation the client cannot show
   * is approved by the owner on `<publicUrl>/approve/<id>`.
   */
  approvals: boolean;
  /**
   * Networks (CIDR) that may use OAuth access tokens on the MCP path and
   * call the token endpoint. Empty means no restriction.
   */
  apiNetworks: string[];
}

/** Upload links for draft attachments, docs/architecture.md, "Upload links". */
export interface UploadSettings {
  /** Origin the links point to, default http.oauth.publicUrl. Without either there are no links. */
  publicUrl?: string;
  /** A link can be used this many minutes after it was issued. */
  linkMinutes: number;
  /** An uploaded file can be attached this many hours after the upload. */
  keepHours: number;
  /** Largest file, also bounded by attachments.maxUploadBytes. */
  maxFileBytes: number;
  /** Links and uploaded files kept at the same time. */
  maxFiles: number;
  /** Bytes of the uploaded files kept at the same time. */
  maxTotalBytes: number;
}

export interface HttpSettings {
  host: string;
  port: number;
  path: string;
  tls?: { certFile: string; keyFile: string };
  allowedHosts: string[];
  allowedOrigins: string[];
  /** Peers whose CF-Connecting-IP header names the client address. */
  trustedProxies: string[];
  maxSessions: number;
  sessionIdleMinutes: number;
  tokens: Record<string, HttpToken>;
  oauth?: OAuthSettings;
  uploads: UploadSettings;
}

/** Restrictions of an HTTP token. Every field can only tighten the base settings. */
export interface Profile {
  readOnly?: boolean;
  accounts?: string[];
  /** Category ids or tool names. */
  disable?: string[];
  /** Category ids or tool names whose every call the user confirms, whatever `categories` says. */
  ask?: string[];
  confirmChanges?: ConfirmMode;
  confirmDestructive?: ConfirmMode;
  outboundConfirm?: ConfirmMode;
}

export interface CategorySettings {
  enabled: boolean;
  tools: Record<string, ToolSwitch>;
}

export interface Settings {
  version: 1;
  readOnly: boolean;
  /**
   * Set by setup for the profile "Read and drafts": only tools the preset
   * allows (src/config/preset.ts) can be active, whatever `categories` says.
   */
  toolPreset?: ToolPreset;
  /**
   * When tools without a level of their own ask: confirmChanges for changes
   * that delete and send nothing, confirmDestructive for deletions,
   * safety.outbound.confirm for what reaches other people.
   */
  confirmChanges: ConfirmMode;
  confirmDestructive: ConfirmMode;
  defaultAccount?: string;
  accounts: Record<string, AccountSettings>;
  attachments: AttachmentSettings;
  safety: SafetySettings;
  audit: AuditSettings;
  limits: LimitSettings;
  http: HttpSettings;
  profiles: Record<string, Profile>;
  categories: Record<string, CategorySettings>;
}
