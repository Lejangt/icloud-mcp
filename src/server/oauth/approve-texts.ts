/*
 * Texts of the approval page (approve-page.ts), one object per language with
 * the same keys (test/approvals.test.ts checks it). `{name}` is replaced by
 * a value, which the page escapes together with the text.
 */

export const APPROVE_LANGUAGES = ['en', 'de'] as const;
export type ApproveLanguage = (typeof APPROVE_LANGUAGES)[number];

const en = {
  signInTitle: 'Sign in',
  signInIntro: 'Sign in to see the request and decide.',
  password: 'Password',
  totp: 'Code from the authenticator app',
  signIn: 'Sign in',
  signInFailed: 'The password or the code is wrong.',
  title: 'Approve this action?',
  warning:
    'Only approve it if you asked for exactly this. If you did not expect the request, choose Deny.',
  client: 'Requested by',
  tool: 'Tool',
  account: 'iCloud account',
  effect: 'Effect',
  effectOutbound: 'Sends data to other people. This cannot be undone.',
  effectDestructive: 'Changes or deletes data. This cannot be undone.',
  effectReversible: 'Changes data or moves it to the trash.',
  effectChange: 'Changes data in iCloud.',
  effectRead: 'Reads data and passes it to the client.',
  content: 'Content',
  escapes:
    'Text is shown as it is. Characters that are invisible or could mislead you are shown as \\uXXXX, in ' +
    'addresses, file names and links also letters of other scripts and special characters.',
  validity: 'Valid for: {time}. The approval counts once.',
  approve: 'Approve',
  deny: 'Deny',
  approvedTitle: 'Approved',
  approvedText: 'Go back to the conversation and say you approved it. The action will then run.',
  deniedTitle: 'Denied',
  deniedText: 'The action will not run.',
  goneTitle: 'Nothing to approve',
  goneText: 'This request has expired, was already used, or does not exist.',
  formTitle: 'Request refused',
  formText: 'The form is no longer valid. Open the link again.',
  invalidTitle: 'Invalid request',
  invalidText: 'The form could not be read.',
  tooManyTitle: 'Too many attempts',
  tooManyText: 'Too many attempts. Try again later.',
  busyTitle: 'Busy',
  busyText: 'The server is busy. Try again in a moment.',
  unavailableTitle: 'Not available',
  unavailableText:
    'The server cannot handle the request now. Check the server log and the sign-in setup.',
};

export type ApproveTexts = Record<keyof typeof en, string>;

const de: ApproveTexts = {
  signInTitle: 'Anmelden',
  signInIntro: 'Melde dich an, um die Anfrage zu sehen und zu entscheiden.',
  password: 'Passwort',
  totp: 'Code aus der Authenticator-App',
  signIn: 'Anmelden',
  signInFailed: 'Das Passwort oder der Code ist falsch.',
  title: 'Diese Aktion freigeben?',
  warning:
    'Gib sie nur frei, wenn du genau das beauftragt hast. Hast du die Anfrage nicht erwartet, wähle Ablehnen.',
  client: 'Angefragt von',
  tool: 'Werkzeug',
  account: 'iCloud-Konto',
  effect: 'Wirkung',
  effectOutbound: 'Sendet Daten an andere Personen. Das lässt sich nicht rückgängig machen.',
  effectDestructive: 'Ändert oder löscht Daten. Das lässt sich nicht rückgängig machen.',
  effectReversible: 'Ändert Daten oder verschiebt sie in den Papierkorb.',
  effectChange: 'Ändert Daten in iCloud.',
  effectRead: 'Liest Daten und gibt sie an den Client weiter.',
  content: 'Inhalt',
  escapes:
    'Text steht so da, wie er ist. Unsichtbare und irreführende Zeichen stehen als \\uXXXX da, in Adressen, ' +
    'Dateinamen und Links auch Buchstaben anderer Schriften und Sonderzeichen.',
  validity: 'Noch gültig: {time}. Die Freigabe gilt einmal.',
  approve: 'Freigeben',
  deny: 'Ablehnen',
  approvedTitle: 'Freigegeben',
  approvedText:
    'Geh zurück zur Unterhaltung und sag, dass du es freigegeben hast. Erst dann wird die Aktion ausgeführt.',
  deniedTitle: 'Abgelehnt',
  deniedText: 'Die Aktion wird nicht ausgeführt.',
  goneTitle: 'Nichts freizugeben',
  goneText: 'Diese Anfrage ist abgelaufen, wurde schon verwendet oder existiert nicht.',
  formTitle: 'Anfrage abgewiesen',
  formText: 'Das Formular ist nicht mehr gültig. Öffne den Link noch einmal.',
  invalidTitle: 'Ungültige Anfrage',
  invalidText: 'Das Formular konnte nicht gelesen werden.',
  tooManyTitle: 'Zu viele Versuche',
  tooManyText: 'Zu viele Versuche. Versuch es später noch einmal.',
  busyTitle: 'Ausgelastet',
  busyText: 'Der Server ist ausgelastet. Versuch es gleich noch einmal.',
  unavailableTitle: 'Nicht verfügbar',
  unavailableText:
    'Der Server kann die Anfrage gerade nicht bearbeiten. Prüfe das Server-Log und ob die Anmeldung eingerichtet ist.',
};

export const APPROVE_TEXTS: Record<ApproveLanguage, ApproveTexts> = { en, de };

/** The supported language an Accept-Language header prefers, English without a match. */
export function approveLanguage(header: string | undefined): ApproveLanguage {
  let best: ApproveLanguage = 'en';
  let bestQuality = 0;
  for (const part of (header ?? '').slice(0, 1000).split(',')) {
    const [range = '', ...params] = part.split(';').map((p) => p.trim().toLowerCase());
    const language = APPROVE_LANGUAGES.find((l) => range === l || range.startsWith(`${l}-`));
    const q = params.find((p) => p.startsWith('q='));
    const quality = q === undefined ? 1 : Number(q.slice(2));
    // The first of equal entries wins, an invalid quality (NaN) never does.
    if (language !== undefined && quality > bestQuality) {
      best = language;
      bestQuality = quality;
    }
  }
  return best;
}
