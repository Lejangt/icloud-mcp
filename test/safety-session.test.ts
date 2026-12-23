import { describe, expect, it } from 'vitest';
import {
  createSafetySession,
  createUntrustedMark,
  MAX_WRITTEN_CONTACTS,
} from '../src/safety/session.js';

describe('SafetySession marks third party content', () => {
  it('starts unmarked', () => {
    const s = createSafetySession();
    expect(s.hasUntrusted).toBe(false);
    expect(s.untrustedResults).toBe(0);
  });

  it('stays marked for the rest of the session and counts the results', () => {
    const s = createSafetySession();
    s.markUntrusted();
    expect(s.hasUntrusted).toBe(true);
    s.markUntrusted();
    s.recordOutbound('a');
    expect(s.untrustedResults).toBe(2);
    expect(s.hasUntrusted).toBe(true);
  });

  it('cannot be unmarked from outside', () => {
    const s = createSafetySession();
    s.markUntrusted();
    expect(() => {
      (s as { hasUntrusted: boolean }).hasUntrusted = false;
    }).toThrow(TypeError);
    expect(s.hasUntrusted).toBe(true);
  });

  it('keeps the mark per session', () => {
    const a = createSafetySession();
    const b = createSafetySession();
    a.markUntrusted();
    expect(b.hasUntrusted).toBe(false);
    expect(a.id).not.toBe(b.id);
    expect(a.id).toMatch(/^[0-9a-f]{8}$/);
  });

  it('counts outbound actions per account', () => {
    const s = createSafetySession();
    s.recordOutbound('private');
    s.recordOutbound('private');
    s.recordOutbound('work');
    expect(s.outboundCount('private')).toBe(2);
    expect(s.outboundCount('work')).toBe(1);
    expect(s.outboundCount('other')).toBe(0);
  });
});

describe('contacts a client wrote', () => {
  it('are kept per account and shared by every session of the client (HTTP)', () => {
    const mark = createUntrustedMark();
    const first = createSafetySession(mark);
    first.noteWrittenContact('lab', 'https://x/card/a.vcf', ['Evil@Attacker.example']);
    // A reconnect of the same client opens a new session on the same mark.
    const second = createSafetySession(mark);
    const written = second.writtenContacts('lab');
    expect([...written.ids]).toEqual(['https://x/card/a.vcf']);
    expect([...written.emails]).toEqual(['evil@attacker.example']);
    expect(second.writtenContacts('other').ids.size).toBe(0);
    // Another client has its own mark.
    expect(createSafetySession().writtenContacts('lab').ids.size).toBe(0);
  });

  it('fail closed when too many were recorded', () => {
    const s = createSafetySession();
    for (let i = 0; i <= MAX_WRITTEN_CONTACTS; i++) s.noteWrittenContact('lab', `id-${i}`, []);
    const written = s.writtenContacts('lab');
    expect(written.overflow).toBe(true);
    expect(written.ids.size).toBe(0);
    s.noteWrittenContact('lab', 'later', []);
    expect(s.writtenContacts('lab').ids.size).toBe(0);
  });
});
