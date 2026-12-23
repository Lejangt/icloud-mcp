import { ICloudError } from './errors.js';
import {
  describeContact,
  inlinePhotoOf,
  isGroup,
  MAX_PHOTO_BYTES,
  newContactUid,
  parseVCard,
  photoType,
  serializeVCard,
  unfold,
  updateContact,
} from './vcard.js';

/*
 * vCard text from outside as contacts of the address book. Runs in the
 * worker of the calendar objects (ical-tasks.ts), so its time is bounded.
 *
 * Only vCard 3.0, the version iCloud stores: 2.1 and 4.0 write encodings,
 * parameters and photos in other ways. Media named by a URL is dropped, a
 * client would load it from a host the author of the card chose.
 */

/** Largest text read, as for calendar objects. */
export const MAX_CARD_IMPORT_CHARS = 1024 * 1024;
export const MAX_IMPORT_CARDS = 200;
const MAX_UID_CHARS = 255;

export interface ImportedCard {
  /** Name of the contact, empty when the card could not be read. */
  name: string;
  uid?: string;
  /** The card as it is stored. Missing with `problem`. */
  text?: string;
  /** Mail addresses in the card, for the list of contacts this client wrote. */
  emails: string[];
  removed: string[];
  problem?: string;
}

function invalid(message: string): ICloudError {
  return new ICloudError(message, { service: 'carddav', code: 'invalid' });
}

/** The cards of a text, each from BEGIN:VCARD to its END:VCARD. */
function cardTexts(text: string): string[] {
  const out: string[] = [];
  let current: string[] | undefined;
  for (const line of unfold(text)) {
    const upper = line.trimEnd().toUpperCase();
    if (upper === 'BEGIN:VCARD') {
      if (current) throw invalid('The text is not valid: a vCard begins inside another one.');
      if (out.length >= MAX_IMPORT_CARDS) {
        throw invalid(
          `The text holds more than ${MAX_IMPORT_CARDS} vCards, split it. Nothing was imported.`,
        );
      }
      current = [upper];
    } else if (upper === 'END:VCARD') {
      if (!current) throw invalid('The text is not valid: a vCard ends that did not begin.');
      out.push([...current, upper].join('\r\n'));
      current = undefined;
    } else if (current) {
      current.push(line);
    }
  }
  if (current) throw invalid('The text is not valid: the last vCard has no end.');
  if (out.length === 0) throw invalid('The text holds no vCard.');
  return out;
}

function importOne(text: string, now: Date): ImportedCard {
  const card = parseVCard(text);
  const version = card.props.find((p) => p.name === 'VERSION')?.value.trim();
  if (version !== '3.0') {
    throw invalid('Only vCard 3.0 is imported, export the contact in that version.');
  }
  if (isGroup(card)) throw invalid('It is a contact group, groups are not imported.');
  // Written with a group, parameters or spaces another reader may still take it for a second card.
  if (card.props.some((p) => p.name === 'BEGIN' || p.name === 'END')) {
    throw invalid('It holds another object inside the vCard.');
  }
  const removed = new Set<string>();
  let photos = 0;
  card.props = card.props.filter((p) => {
    if (p.name === 'LOGO' || p.name === 'SOUND' || p.name === 'AGENT') {
      removed.add(p.name);
      return false;
    }
    if (p.name !== 'PHOTO') return true;
    const photo = inlinePhotoOf(p);
    const fits =
      photo !== undefined && photo.length <= MAX_PHOTO_BYTES && photoType(photo) !== undefined;
    if (!fits || photos > 0) {
      removed.add('PHOTO');
      return false;
    }
    photos++;
    return true;
  });
  const uids = card.props.filter((p) => p.name === 'UID');
  const uid = describeContact(card).uid;
  // Members of groups are named by UID, so it must be a single plain value.
  const keep =
    uids.length === 1 &&
    uid !== '' &&
    uid.length <= MAX_UID_CHARS &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f-\u009f]/.test(uid);
  const stored = keep ? uid : newContactUid();
  if (!keep) {
    card.props = card.props.filter((p) => p.name !== 'UID');
    card.props.push({ name: 'UID', params: '', value: stored });
  }
  // An empty change completes the name fields iCloud needs and stamps REV.
  const out = updateContact(serializeVCard(card), {}, now);
  const data = describeContact(parseVCard(out));
  return {
    name: data.displayName,
    uid: stored,
    text: out,
    emails: data.emails.map((e) => e.value),
    removed: [...removed].sort(),
  };
}

/** Every card of the text, ready to be stored or with the reason why not. */
export function splitCards(text: string, nowMs: number): ImportedCard[] {
  const now = new Date(nowMs);
  return cardTexts(text).map((card) => {
    try {
      return importOne(card, now);
    } catch (err) {
      const problem = err instanceof ICloudError ? err.message : 'The vCard cannot be read.';
      return { name: '', emails: [], removed: [], problem };
    }
  });
}
