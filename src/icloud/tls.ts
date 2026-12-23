import { X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import tls from 'node:tls';
import { untrustedFileProblem } from '../config/file-trust.js';
import { expandHome } from '../config/paths.js';
import { ICloudError } from './errors.js';

/*
 * TLS settings shared by DavHttp, the IMAP and the SMTP connection. The
 * certificate is always verified against the system CAs (plus an optional
 * CA file) with the host name checked, minimum TLS 1.2. There is no option
 * to switch verification off.
 */

const MAX_CA_FILE_BYTES = 4 * 1024 * 1024;

/** Bundled CAs plus NODE_EXTRA_CA_CERTS and the OS store when Node runs with --use-system-ca. */
export function systemCertificates(): string[] {
  const getter = (tls as { getCACertificates?: (type?: string) => string[] }).getCACertificates;
  return typeof getter === 'function' ? getter('default') : [...tls.rootCertificates];
}

/**
 * Reads endpoints.tls.caFile through one handle. On POSIX the file must
 * belong to the server user or root and must not be writable by group or
 * others, because whoever controls it decides which servers get the
 * app-specific password. Returns the PEM certificates only.
 */
export async function readCaFile(caFile: string, alias: string): Promise<string> {
  const file = expandHome(caFile);
  const shown = JSON.stringify(file);
  const fail = (reason: string) =>
    new ICloudError(`Account "${alias}": endpoints.tls.caFile ${shown} ${reason}`, {
      service: 'account',
      code: 'tls',
    });
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    throw fail(`cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  let pem: string;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw fail('is not a file');
    if (info.size > MAX_CA_FILE_BYTES) throw fail('is larger than 4 MiB');
    if (process.platform !== 'win32') {
      const problem = untrustedFileProblem('endpoints.tls.caFile', {
        path: file,
        mode: info.mode,
        uid: info.uid,
      });
      if (problem) throw fail(`is not trusted: ${problem}`);
    }
    pem = await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!blocks || blocks.length === 0) throw fail('contains no PEM certificate');
  for (const block of blocks) {
    try {
      new X509Certificate(block);
    } catch {
      throw fail('contains an invalid certificate');
    }
  }
  return blocks.join('\n');
}

/** SNI server name: the host name, or undefined for IP addresses (SNI forbids them). */
export function serverName(hostname: string): string | undefined {
  const bare = hostname.replace(/^\[|\]$/g, '');
  return isIP(bare) === 0 ? bare : undefined;
}

/**
 * Client TLS options: verification on, minimum TLS 1.2, system CAs plus
 * `extraCa` when given. Without an extra CA the `ca` option is left out so
 * Node uses its default store.
 */
export function clientTlsOptions(host: string, extraCa?: string): tls.ConnectionOptions {
  const name = serverName(host);
  return {
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    ...(name !== undefined ? { servername: name } : {}),
    ...(extraCa !== undefined ? { ca: [...systemCertificates(), extraCa] } : {}),
  };
}

/** TLS error codes of Node that mean the certificate did not verify. */
export function isCertificateError(err: unknown): boolean {
  // A socket error may come without a cause, so err can be undefined here.
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return (
    typeof code === 'string' &&
    (/CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|ERR_TLS_CERT_ALTNAME_INVALID|HOSTNAME/.test(code) ||
      code === 'ERR_SSL_WRONG_VERSION_NUMBER')
  );
}
