import type { Colors } from './context.js';
import { pad } from './common.js';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

/** One line of a check report (doctor, account test). Never holds a secret. */
export interface CheckLine {
  status: CheckStatus;
  label: string;
  detail: string;
}

const LABEL_WIDTH = 12;

export function statusTag(status: CheckStatus, c: Colors): string {
  switch (status) {
    case 'ok':
      return c.green(pad('ok', 5));
    case 'warn':
      return c.yellow(pad('warn', 5));
    case 'fail':
      return c.red(pad('FAIL', 5));
    default:
      return c.dim(pad('skip', 5));
  }
}

export function renderLine(line: CheckLine, c: Colors): string {
  return `  ${statusTag(line.status, c)} ${pad(line.label, LABEL_WIDTH)} ${line.detail}\n`;
}

/** A titled block of check lines, for example one account with its services. */
export function renderReport(
  title: string,
  subtitle: string,
  lines: CheckLine[],
  c: Colors,
): string {
  let out = `${c.bold(title)}  ${c.dim(subtitle)}\n`;
  for (const line of lines) out += renderLine(line, c);
  return out;
}
