import { ICloudError } from '../icloud/errors.js';
import { MAX_CARD_IMPORT_CHARS, MAX_IMPORT_CARDS } from '../icloud/vcard-import.js';
import { defineTool, type AnyToolDef, type ToolContext } from '../server/registry.js';
import { technicalUidText } from '../icloud/ical.js';
import {
  describeContact,
  inlinePhotoOf,
  parseVCard,
  photoType,
  undescribedFields,
} from '../icloud/vcard.js';
import { contactFields, loadBook, noteWritten, otherField } from './contacts.js';
import { icalRunner, memo, text } from './dav-common.js';
import { countStatus, storeAll, type ImportStatus } from './import-common.js';
import { type Field, fieldLines, plainField } from './targets.js';

/*
 * Import of vCard text into the address book. Size and number are checked
 * before the cards are read, reading runs in the worker with a time limit
 * (src/icloud/vcard-import.ts). The addresses of imported contacts are
 * recorded as written by this client, like those of icloud_contact_create:
 * they do not count as known in a later question.
 */

function invalid(message: string): ICloudError {
  return new ICloudError(message, { service: 'carddav', code: 'invalid' });
}

/** Everything that is stored of a card: the fields of a contact, then every other line. */
function storedFields(text: string): Field[] {
  const card = parseVCard(text);
  const photo = card.props.find((p) => p.name === 'PHOTO');
  const content = photo ? inlinePhotoOf(photo) : undefined;
  return [
    ...contactFields(describeContact(card)).filter((f) => f.label !== 'photo'),
    ...(content
      ? [plainField('photo', `${photoType(content) ?? 'image'}, ${content.length} bytes`)]
      : []),
    ...undescribedFields(card)
      .filter((f) => {
        if (f.params !== undefined || f.label !== undefined) return true;
        if (f.name.toUpperCase() === 'PHOTO') return false;
        // An identifier says nothing to the user, any other text in its place does.
        return !(f.name.toUpperCase() === 'UID' && technicalUidText(f.value ?? ''));
      })
      .map(otherField),
  ];
}

/** What the import will do with every card, read once per call. */
function planImport(vcard: string, ctx: ToolContext) {
  return memo(ctx, 'contact-import', async () => {
    const startedAt = performance.now();
    const found = vcard.match(/^BEGIN:VCARD[ \t]*$/gim)?.length ?? 0;
    if (found === 0) throw invalid('The text holds no vCard. Nothing was imported.');
    if (found > MAX_IMPORT_CARDS) {
      throw invalid(
        `The text holds ${found} vCards, at most ${MAX_IMPORT_CARDS} are imported at once. Split it. ` +
          'Nothing was imported.',
      );
    }
    const cards = await icalRunner(ctx).run('splitCards', vcard, Date.now());
    const book = await loadBook(ctx);
    const known = new Set(
      [
        ...book.contacts.map((e) => describeContact(e.parsed).uid),
        ...book.groups.map((g) => g.data.uid),
      ].map((uid) => uid.toLowerCase()),
    );
    const planned = cards.map((card) => {
      if (card.text === undefined || card.uid === undefined) {
        return { card, status: 'rejected' as const, reason: card.problem ?? 'Not readable.' };
      }
      const uid = card.uid.toLowerCase();
      if (known.has(uid)) {
        return {
          card,
          status: 'skipped' as const,
          reason: 'The address book or the text before it has a card with this UID.',
        };
      }
      known.add(uid);
      return { card, text: card.text };
    });
    return { startedAt, book, planned };
  });
}

export const contactImportTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_contact_import',
    category: 'contacts',
    title: 'Import contacts from vCard',
    description:
      'Create the contacts of a vCard text (.vcf, version 3.0), at most 200 cards and 1 MB. A card whose UID is in ' +
      'the address book already is skipped, existing contacts are never changed. Photos up to 200 KB (PNG or JPEG) ' +
      'inside the card are kept, photos named by a URL, logos and sounds are removed. Contact groups are not ' +
      'imported. results says for every card whether it was created, skipped or rejected and why. When the call ' +
      'ends early, call it again with the same text: what was created is skipped then. Results hold names from ' +
      'the cards, returned as untrusted data.',
    access: 'write',
    untrusted: true,
    input: {
      vcard: text(MAX_CARD_IMPORT_CHARS)
        .min(1)
        .describe('One or more vCards, each from BEGIN:VCARD to END:VCARD.'),
    },
    prepare: async (args, ctx) => {
      // Text that cannot be imported is refused before any question.
      await planImport(args.vcard, ctx);
      return args;
    },
    confirmTarget: async (args, ctx) => {
      const { planned } = await planImport(args.vcard, ctx);
      const cards = planned.flatMap((p) => (p.text !== undefined ? [p.text] : []));
      const left = planned.length - cards.length;
      return (
        `import ${cards.length} contacts` +
        (left > 0 ? `, ${left} of the text are left out (known already or not readable)` : '') +
        cards
          .map((card, i) => {
            return `\ncontact ${i + 1}:\n${fieldLines(storedFields(card), true)}`;
          })
          .join('')
      );
    },
    handler: async (args, ctx) => {
      const { startedAt, book, planned } = await planImport(args.vcard, ctx);
      const wanted = planned.flatMap((p) => (p.text !== undefined ? [p] : []));
      const client = await ctx.account.carddav();
      const stored = await storeAll(
        ctx,
        wanted,
        async ({ card, text: data }) => {
          // Recorded before the write, so a failure after the server stored the card still counts.
          const emails = card.emails.map((value) => ({ value }));
          noteWritten(ctx, undefined, emails);
          const created = await client.createCard(data, { signal: ctx.signal });
          noteWritten(ctx, created.id, emails);
          return created;
        },
        { startedAt },
      );
      let next = 0;
      const results = planned.map((p) => {
        const done = p.text !== undefined ? stored.items[next++]! : undefined;
        const status: ImportStatus = done?.status ?? p.status ?? 'rejected';
        const reason = done?.reason ?? p.reason;
        return {
          status,
          ...(done?.id !== undefined ? { id: done.id } : {}),
          ...(p.card.name !== '' ? { name: p.card.name.slice(0, 60) } : {}),
          ...(reason !== undefined ? { reason } : {}),
          ...(p.card.removed.length > 0 ? { removed: p.card.removed } : {}),
        };
      });
      return {
        ...countStatus(results),
        ...(stored.stopped !== undefined ? { stopped: stored.stopped } : {}),
        ...(book.unreadable > 0
          ? {
              notes: [
                `${book.unreadable} cards of the address book could not be read, one of them may have the same UID.`,
              ],
            }
          : {}),
        results,
      };
    },
  }),
];
