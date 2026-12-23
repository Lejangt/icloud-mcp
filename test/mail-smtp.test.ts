import { simpleParser } from 'mailparser';
import { describe, expect, it } from 'vitest';
import { ICloudError, isNotSent } from '../src/icloud/errors.js';
import { buildMessage, createSmtpMailSender } from '../src/icloud/smtp.js';
import {
  SmtpConnection,
  type SmtpEnvelopeMail,
  type SmtpTransportLike,
} from '../src/icloud/smtp-connection.js';
import type { OutgoingMessage } from '../src/icloud/types.js';
import { FAKE_PASSWORD } from './helpers/fixtures.js';

const base: OutgoingMessage = {
  from: { name: 'Lab', address: 'lab@icloud.com' },
  to: [{ address: 'bob@example.com' }],
  cc: [{ address: 'carol@example.net' }],
  bcc: [{ address: 'hidden@example.org' }],
  subject: 'Grüße',
  text: 'Hello Bob\n.\nsee you',
};

function headerBlock(source: Buffer): string {
  const text = source.toString('utf8');
  return text.slice(0, text.search(/\r?\n\r?\n/));
}

describe('buildMessage', () => {
  it('keeps Bcc out of the headers and puts it into the envelope only', async () => {
    const built = await buildMessage(base);
    const headers = headerBlock(built.source);
    expect(headers).not.toMatch(/^bcc:/im);
    expect(built.source.toString()).not.toContain('hidden@example.org');
    expect(built.envelope).toEqual({
      from: 'lab@icloud.com',
      to: ['bob@example.com', 'carol@example.net', 'hidden@example.org'],
    });
    const parsed = await simpleParser(built.source);
    expect(parsed.subject).toBe('Grüße');
    expect(parsed.text?.trim()).toBe('Hello Bob\n.\nsee you');
  });

  it('keeps Bcc in a draft so the user sees it', async () => {
    const built = await buildMessage(base, { keepBcc: true });
    expect(headerBlock(built.source)).toMatch(/^Bcc: hidden@example\.org$/im);
  });

  it('sets a Message-ID with the domain of the sender and the threading headers', async () => {
    const built = await buildMessage({
      ...base,
      from: { address: 'Jane@Me.com' },
      inReplyTo: '<report-1@example.org>',
      references: ['<older-0@example.org>', '<report-1@example.org>'],
    });
    expect(built.messageId).toMatch(/^<[0-9a-f]{32}@me\.com>$/);
    const headers = headerBlock(built.source);
    expect(headers).toContain(`Message-ID: ${built.messageId}`);
    expect(headers).toContain('In-Reply-To: <report-1@example.org>');
    expect(headers).toContain('References: <older-0@example.org> <report-1@example.org>');
    expect(headers).toContain('From: jane@me.com');
  });

  it('sends plain text only, attachments come from buffers', async () => {
    const built = await buildMessage({
      ...base,
      attachments: [{ filename: 'report.txt', content: Buffer.from('numbers') }],
    });
    const parsed = await simpleParser(built.source);
    expect(parsed.html).toBe(false);
    expect(parsed.attachments.map((a) => [a.filename, a.content.toString()])).toEqual([
      ['report.txt', 'numbers'],
    ]);
  });

  it('refuses values that would break the header block, marked as not sent', async () => {
    const cases: OutgoingMessage[] = [
      { ...base, subject: 'Hi\r\nBcc: evil@attacker.example' },
      { ...base, to: [{ address: 'bob@example.com\r\nBcc: evil@attacker.example' }] },
      { ...base, to: [{ address: 'Bob <bob@example.com>' }] },
      { ...base, from: { name: 'Lab\nBcc: evil@attacker.example', address: 'lab@icloud.com' } },
      { ...base, inReplyTo: '<a@b>\r\nBcc: evil@attacker.example' },
      { ...base, references: ['not-a-message-id'] },
      { ...base, to: [], cc: [], bcc: [] },
    ];
    for (const message of cases) {
      const err = await buildMessage(message).catch((e: unknown) => e);
      expect(err, JSON.stringify(message)).toBeInstanceOf(ICloudError);
      expect(isNotSent(err)).toBe(true);
    }
  });
});

describe('createSmtpMailSender', () => {
  function connection(fail?: unknown) {
    const mails: SmtpEnvelopeMail[] = [];
    const transport: SmtpTransportLike = {
      verify: async () => true,
      sendMail: async (mail) => {
        if (fail) throw fail;
        mails.push(mail);
        return {
          messageId: 'ignored',
          accepted: mail.envelope.to,
          rejected: [],
          pending: [],
          envelope: { from: mail.envelope.from, to: mail.envelope.to },
          response: '250 OK',
          envelopeTime: 1,
          messageTime: 1,
          messageSize: mail.raw.length,
        };
      },
      close: () => undefined,
    };
    const conn = new SmtpConnection({
      alias: 'lab',
      host: 'smtp.mail.me.com',
      port: 587,
      security: 'starttls',
      user: 'lab@icloud.com',
      password: async () => FAKE_PASSWORD,
      timeoutMs: 1000,
      createTransport: () => transport,
    });
    return { conn, mails };
  }

  it('hands the raw source and the envelope to the connection, without a network', async () => {
    const { conn, mails } = connection();
    const sent = await createSmtpMailSender(conn).send(base);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.envelope.to).toContain('hidden@example.org');
    expect(mails[0]!.raw.toString()).not.toContain('hidden@example.org');
    expect(sent.source.equals(mails[0]!.raw)).toBe(true);
    expect(sent.messageId).toMatch(/@icloud\.com>$/);
    expect(sent.accepted).toHaveLength(3);
  });

  it('marks a refused login as not sent, other failures may have sent', async () => {
    const auth = connection(Object.assign(new Error('535 auth'), { code: 'EAUTH' }));
    expect(
      isNotSent(
        await createSmtpMailSender(auth.conn)
          .send(base)
          .catch((e) => e),
      ),
    ).toBe(true);
    const lost = connection(Object.assign(new Error('connection lost'), { code: 'ESOCKET' }));
    const err = await createSmtpMailSender(lost.conn)
      .send(base)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ICloudError);
    expect(isNotSent(err)).toBe(false);
  });
});
