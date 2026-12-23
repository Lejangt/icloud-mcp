import { describe, expect, it } from 'vitest';
import { PolicyError } from '../src/icloud/errors.js';
import { createPolicy, stricterConfirm } from '../src/policy/policy.js';
import { createSlidingWindowLimiter } from '../src/policy/ratelimit.js';
import { settingsFrom } from './helpers/fixtures.js';

const settings = settingsFrom({
  defaultAccount: 'personal',
  confirmDestructive: 'auto',
  accounts: {
    personal: {
      appleId: 'jane@icloud.com',
      password: { source: 'keyring' },
      calendars: { read: ['*'], write: ['Work', 'Family'] },
      mailboxes: { read: ['INBOX', 'Archive/**', 'Drafts'], write: ['INBOX', 'Drafts'] },
      mail: {
        senders: ['jane@icloud.com', 'Jane.Doe@iCloud.com'],
        recipients: ['*@example.com', 'bob@other.org'],
      },
    },
    work: {
      appleId: 'jd@company.example',
      password: { source: 'keyring' },
      readOnly: true,
      calendars: { read: ['Team*', 'https://caldav.icloud.com/1/calendars/abc/'] },
    },
    family: {
      appleId: 'fam@me.com',
      password: { source: 'keyring' },
    },
  },
  safety: { outbound: { confirm: 'auto' } },
  profiles: {
    readonly: { readOnly: true },
    limited: {
      accounts: ['work', 'family'],
      disable: ['mail'],
      confirmDestructive: 'never',
      outboundConfirm: 'always',
    },
  },
});

describe('effective policy without profile', () => {
  const p = createPolicy(settings);

  it('uses the base settings', () => {
    expect(p.profile).toBe('default');
    expect(p.readOnly).toBe(false);
    expect(p.accountAliases()).toEqual(['personal', 'work', 'family']);
    expect(p.defaultAccount()).toBe('personal');
    expect(p.accountReadOnly('personal')).toBe(false);
    expect(p.accountReadOnly('work')).toBe(true);
    expect(p.accountReadOnly('nope')).toBe(true);
  });

  it('calendar lists match the display name or the id, write needs read as well', () => {
    expect(p.canReadCalendar('personal', { name: 'Anything', owner: 'self' })).toBe(true);
    expect(p.canWriteCalendar('personal', { name: 'work', owner: 'self' })).toBe(true);
    expect(p.canWriteCalendar('personal', { name: 'Birthdays', owner: 'self' })).toBe(false);
    expect(p.canReadCalendar('work', { name: 'Team Berlin', owner: 'self' })).toBe(true);
    expect(p.canReadCalendar('work', { name: 'Private', owner: 'self' })).toBe(false);
    expect(
      p.canReadCalendar('work', {
        name: 'Private',
        owner: 'self',
        id: 'https://caldav.icloud.com/1/calendars/abc/',
      }),
    ).toBe(true);
    // work is read-only, so nothing there is writable.
    expect(p.canWriteCalendar('work', { name: 'Team Berlin', owner: 'self' })).toBe(false);
    expect(p.canReadCalendar('personal', {})).toBe(false);
    expect(p.canReadCalendar('nope', { name: 'x', owner: 'self' })).toBe(false);
  });

  it('matches a calendar of someone else by id only, its owner chooses the name', () => {
    const foreign = { name: 'Family', owner: 'other' as const };
    // A calendar named "Family" by a third party does not get into calendars.write by that name.
    expect(p.canWriteCalendar('personal', foreign)).toBe(false);
    expect(p.canWriteCalendar('personal', { name: 'Family', owner: 'self' })).toBe(true);
    // Without an owner the name does not count either.
    expect(p.canWriteCalendar('personal', { name: 'Family' })).toBe(false);
    expect(p.canReadCalendar('work', { name: 'Team Berlin', owner: 'other' })).toBe(false);
    expect(p.canReadCalendar('work', { name: 'Team Berlin' })).toBe(false);
    // By id it matches as before.
    expect(
      p.canReadCalendar('work', {
        name: 'Anything',
        owner: 'other',
        id: 'https://caldav.icloud.com/1/calendars/abc/',
      }),
    ).toBe(true);
    // A pattern of stars only selects every calendar, no name is steered into it.
    expect(p.canReadCalendar('personal', foreign)).toBe(true);
  });

  it('mailbox lists match full paths with / and globs', () => {
    expect(p.canReadMailbox('personal', 'INBOX')).toBe(true);
    expect(p.canReadMailbox('personal', 'inbox')).toBe(true);
    expect(p.canReadMailbox('personal', 'Archive/2026/Q1')).toBe(true);
    expect(p.canReadMailbox('personal', 'Archive')).toBe(false);
    expect(p.canReadMailbox('personal', 'Junk')).toBe(false);
    expect(p.canWriteMailbox('personal', 'Drafts')).toBe(true);
    expect(p.canWriteMailbox('personal', 'Drafts/')).toBe(true);
    expect(p.canWriteMailbox('personal', 'Archive/2026')).toBe(false);
    expect(p.canWriteMailbox('work', 'INBOX')).toBe(false);
  });

  it('checks the sender against mail.senders, normalized', () => {
    expect(p.checkSender('personal', 'JANE@icloud.com')).toEqual({
      ok: true,
      address: 'jane@icloud.com',
    });
    expect(p.checkSender('personal', 'jane.doe@icloud.com')).toEqual({
      ok: true,
      address: 'jane.doe@icloud.com',
    });
    const other = p.checkSender('personal', 'boss@icloud.com');
    expect(other.ok).toBe(false);
    expect(!other.ok && other.reason).toContain('mail.senders');
    expect(p.checkSender('personal', 'Jane <jane@icloud.com>').ok).toBe(false);
    // Without mail.senders the mail address is the only sender.
    expect(p.checkSender('family', 'fam@me.com').ok).toBe(true);
    expect(p.checkSender('family', 'jane@icloud.com').ok).toBe(false);
    // An Apple ID outside icloud.com has no mail address, so no sender.
    const work = p.checkSender('work', 'jd@company.example');
    expect(!work.ok && work.reason).toContain('mail.address');
  });

  it('returns exactly the recipients that are not allowed', () => {
    expect(p.checkRecipients('personal', ['a@example.com', 'BOB@other.org'])).toEqual([]);
    expect(
      p.checkRecipients('personal', [
        'a@example.com',
        'x@mail.example.com',
        'eve@evil.net',
        'Bob <bob@other.org>',
        'not an address',
      ]),
    ).toEqual(['x@mail.example.com', 'eve@evil.net', 'Bob <bob@other.org>', 'not an address']);
    // Default recipients ['*'] allow every valid address.
    expect(p.checkRecipients('family', ['anyone@anywhere.org'])).toEqual([]);
    expect(p.checkRecipients('nope', ['a@example.com'])).toEqual(['a@example.com']);
  });

  it('summary holds no secret references', () => {
    const summary = p.summary();
    expect(summary.accounts.map((a) => a.alias)).toEqual(['personal', 'work', 'family']);
    expect(summary.accounts[1]).toMatchObject({ alias: 'work', readOnly: true });
    expect(summary.accounts[0]!.mail.senders).toEqual(['jane@icloud.com', 'Jane.Doe@iCloud.com']);
    expect(JSON.stringify(summary)).not.toContain('keyring');
    expect(JSON.stringify(summary)).not.toContain('password');
  });
});

describe('profiles only restrict', () => {
  it('readOnly makes every account read-only', () => {
    const p = createPolicy(settings, 'readonly');
    expect(p.readOnly).toBe(true);
    expect(p.accountReadOnly('personal')).toBe(true);
    expect(p.canWriteMailbox('personal', 'INBOX')).toBe(false);
    expect(p.canReadMailbox('personal', 'INBOX')).toBe(true);
  });

  it('limits accounts, disables categories and only tightens confirmation', () => {
    const p = createPolicy(settings, 'limited');
    expect(p.accountAliases()).toEqual(['work', 'family']);
    expect(p.allowsAccount('personal')).toBe(false);
    expect(p.canReadMailbox('personal', 'INBOX')).toBe(false);
    expect(p.checkRecipients('personal', ['a@example.com'])).toEqual(['a@example.com']);
    // personal is the configured default but outside the profile, two accounts remain.
    expect(p.defaultAccount()).toBeUndefined();
    expect(p.isDisabled('mail', 'icloud_mail_send')).toBe(true);
    expect(p.isDisabled('calendar', 'icloud_event_list')).toBe(false);
    expect(p.confirmDestructive).toBe('auto');
    expect(p.outboundConfirm).toBe('always');
    expect(() => p.assertAccount('personal')).toThrow(PolicyError);
    expect(() => p.assertAccount('personal')).toThrow(/not available to this client/);
    expect(() => p.assertAccount('ghost')).toThrow(/Unknown account/);
    expect(() => p.assertAccount('work')).not.toThrow();
    expect(p.summary().accounts.map((a) => a.alias)).toEqual(['work', 'family']);
  });

  it('an unknown profile is an error', () => {
    expect(() => createPolicy(settings, 'ghost')).toThrow(/Unknown profile/);
  });

  it('stricterConfirm orders always over auto over never', () => {
    expect(stricterConfirm('never', 'auto')).toBe('auto');
    expect(stricterConfirm('always', 'never')).toBe('always');
    expect(stricterConfirm('auto', undefined)).toBe('auto');
  });
});

describe('sliding window rate limiter', () => {
  it('allows the limit per key within the window and frees slots as time passes', () => {
    const limiter = createSlidingWindowLimiter(2, 1000);
    expect(limiter.check('a', 0).ok).toBe(true);
    limiter.record('a', 0);
    limiter.record('a', 500);
    const full = limiter.check('a', 600);
    expect(full).toEqual({ ok: false, used: 2, limit: 2, retryAfterMs: 400 });
    expect(limiter.check('b', 600).ok).toBe(true);
    expect(limiter.check('a', 1001).ok).toBe(true);
    expect(limiter.check('a', 1001).used).toBe(1);
  });
});
