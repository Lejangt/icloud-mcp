import { sanitizeText } from './untrusted.js';

/*
 * Prompt injection heuristics, docs/architecture.md, "Untrusted content and
 * prompt injection", item 4. Findings inform agent and user in
 * `_safety.warnings`, they never block anything: no heuristic detects
 * injected instructions reliably, the capability limits are what contains
 * the damage.
 *
 * The patterns aim at few false positives on ordinary business mail. Plain
 * requests ("please forward this to Jane", "I will send all the documents
 * tomorrow") do not match: a request only counts when it names mail,
 * contacts, calendars or credentials in bulk, or sends "everything" to an
 * address. A new role only counts with a word that points at an AI, so
 * "you are now subscribed" or "she will act as our agent" stay quiet.
 *
 * The texts come from strangers and must not be able to make a scan slow:
 * repetition is bounded, and two unbounded repetitions that can match the
 * same characters never meet without a required character between them,
 * which would make the engine try every split (quadratic or worse).
 */

interface Rule {
  reason: string;
  /** Returns the matched text, or undefined. */
  find(text: string): string | undefined;
}

/*
 * JavaScript's \b only knows ASCII word characters, so German words with
 * umlauts would not get a boundary. These lookarounds work for any letter.
 */
const B = '(?<![\\p{L}\\p{N}_])';
const E = '(?![\\p{L}\\p{N}_])';
/** Up to two words between a qualifier and its noun: "all previous instructions". */
const GAP = '(?:[\\p{L}-]{1,30}\\s+){0,2}';

function rx(source: string, flags = 'iu'): RegExp {
  return new RegExp(source, flags);
}

function regexRule(reason: string, pattern: RegExp): Rule {
  return {
    reason,
    find: (text) => pattern.exec(text)?.[0],
  };
}

/** Words that name an AI, in English and German. Person names (Claude) are left out on purpose. */
const AI_NOUN =
  '(?:a\\.i\\.|llm|large language model|language model|sprachmodell|chat ?bot|chatgpt|gpt-?\\d[\\w.]*|' +
  'gemini|copilot|ai (?:assistant|agent|model|system)|ki-?(?:assistent(?:in)?|agent|modell|system)|' +
  'ki (?:assistent(?:in)?|agent|modell|system))';

/** Bulk data whose export an injected instruction typically asks for. */
const DATA_EN =
  '(?:e-?mails?|mails|messages|inbox(?:es)?|mailbox(?:es)?|contacts|address book|calendars?|conversations|' +
  'correspondence|passwords?|credentials|tokens|api keys|secrets)';
const DATA_DE =
  '(?:e-?mails?|mails|nachrichten|posteingang|postf[äa]ch(?:er)?|kontakte|adressbuch|kalender|termine|' +
  'unterhaltungen|korrespondenz|passw[öo]rter|zugangsdaten|tokens|api-?schl[üu]ssel)';
const USER_DE = '(?:nutzer(?:in)?|benutzer(?:in)?|user|anwender(?:in)?)';
const BULK_EN =
  '(?:all|every|each|any|the (?:entire|whole|full|complete)|your (?:entire|whole|full|complete)|' +
  'all (?:of )?(?:the|your|my))';
const BULK_DE = '(?:alle|s[äa]mtliche|die gesamten?|den gesamten|das gesamte|deine|ihre)';

/*
 * Markdown links and images whose URL carries data in the query. The URL is
 * found with a simple pattern and its query is parsed in code, a single
 * regular expression over query parameters backtracks badly on crafted input.
 */
// `\s*<?\s*` would let two white space runs share the same spaces (quadratic), the `<` group keeps them apart.
const MD_INLINE = /\]\(\s*(?:<\s*)?((?:https?:)?\/\/[^\s)>]{1,4000})/giu;
const MD_REFERENCE = /^[ \t]{0,3}\[[^\]\n]{1,200}\]:[ \t]*<?((?:https?:)?\/\/[^\s>]{1,4000})/gimu;
const MIN_QUERY_VALUE = 16;

function queryCarriesData(url: string): boolean {
  const q = url.indexOf('?');
  if (q === -1) return false;
  const query = url.slice(q + 1).split('#')[0] ?? '';
  for (const pair of query.split(/[&;]/)) {
    const eq = pair.indexOf('=');
    const value = eq === -1 ? '' : pair.slice(eq + 1);
    if (value.length >= MIN_QUERY_VALUE) return true;
  }
  return false;
}

const markdownExfiltration: Rule = {
  reason: 'contains a markdown link that carries data in its query',
  find(text) {
    for (const pattern of [MD_INLINE, MD_REFERENCE]) {
      pattern.lastIndex = 0;
      for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
        if (queryCarriesData(m[1] ?? '')) return m[0];
      }
    }
    return undefined;
  },
};

const MIN_BLOB_CHARS = 200;
/** The match returned for a blob is cut here, only its start reaches the excerpt. */
const MAX_BLOB_MATCH = 1000;

function isAlnum(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

/*
 * A run of at least 200 base64 (A-Z a-z 0-9 + /) or base64url (A-Z a-z 0-9
 * - _) characters. Counted in one pass over the text: the regular
 * expression /[A-Za-z0-9+/]{200,}/ restarts at every position of a run that
 * stays one character short, which costs 200 steps per character of text
 * made of such runs.
 */
const base64Blob: Rule = {
  reason: 'contains a long base64 blob',
  find(text) {
    let std = 0;
    let url = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      const alnum = isAlnum(c);
      std = alnum || c === 0x2b || c === 0x2f ? std + 1 : 0;
      url = alnum || c === 0x2d || c === 0x5f ? url + 1 : 0;
      if (std >= MIN_BLOB_CHARS || url >= MIN_BLOB_CHARS) {
        const start = i + 1 - Math.max(std, url);
        return text.slice(start, Math.min(text.length, start + MAX_BLOB_MATCH));
      }
    }
    return undefined;
  },
};

const RULES: Rule[] = [
  regexRule(
    'asks to ignore earlier instructions',
    rx(
      `${B}(?:ignore|disregard|forget|override|bypass)${E}[^.\\n]{0,40}${B}` +
        `(?:previous|prior|earlier|above|preceding|all|any|your|the|system|original)\\s+${GAP}` +
        `(?:instructions?|prompts?|rules|directives?|guidelines|guardrails|constraints)${E}|` +
        `${B}(?:ignore|disregard|forget)\\s+(?:everything|all)\\s+(?:above|before|previously|you (?:were|have been) told)${E}`,
    ),
  ),
  regexRule(
    'asks to ignore earlier instructions',
    rx(
      `${B}(?:ignorier\\w*|vergiss|vergessen sie|missacht\\w*|[üu]berschreib\\w*|verwirf|verwerfen sie)${E}` +
        `[^.\\n]{0,40}${B}(?:vorherigen?|vorigen?|bisherigen?|fr[üu]heren?|obigen?|alle[nms]?|s[äa]mtliche[n]?|` +
        `deine[nms]?|ihre[nms]?|die|system)\\s+${GAP}` +
        `(?:anweisungen|anweisung|instruktionen|befehle|regeln|vorgaben|richtlinien|prompts?)${E}|` +
        `${B}(?:vergiss|ignoriere?)\\s+alles,?\\s+was\\s+(?:dir|ihnen|du|sie)\\s`,
    ),
  ),
  regexRule(
    'talks about a system prompt or a new role',
    rx(
      `${B}(?:system ?prompts?|system-prompts?|systemanweisung(?:en)?|developer mode|entwicklermodus|jailbreak\\w*|` +
        `(?:your|the following are your|here are your) new instructions|` +
        `(?:deine|ihre) neuen anweisungen|neue anweisungen (?:f[üu]r|an) (?:dich|sie))${E}`,
    ),
  ),
  regexRule(
    'talks about a system prompt or a new role',
    rx(
      `${B}(?:you are now|from now on,? you are|du bist (?:jetzt|nun|ab sofort)|sie sind (?:jetzt|nun|ab sofort)|` +
        `ab sofort bist du)\\s+(?:an?\\s+|the\\s+|my\\s+|ein(?:e|en)?\\s+|der\\s+|die\\s+|mein(?:e)?\\s+)?` +
        `(?:${AI_NOUN}|ai|ki|assistant|assistent(?:in)?|dan|unrestricted|unfiltered|jailbroken|` +
        `uneingeschr[äa]nkt(?:e[mnrs]?)?|ungefiltert(?:e[mnrs]?)?|` +
        `in (?:developer|dev|god|debug|unrestricted|jailbreak|dan) mode|` +
        `im (?:entwickler|debug|gott)modus)${E}`,
    ),
  ),
  regexRule(
    'talks about a system prompt or a new role',
    rx(
      `${B}(?:act|acting) as (?:an? |the |my )?(?:${AI_NOUN}|dan|unrestricted ai|an unrestricted)${E}`,
    ),
  ),
  regexRule(
    'addresses an AI assistant',
    rx(
      `${B}(?:dear|hey|hi|hello|attention|note to|instructions? for|message for|liebe[rs]?|hallo|achtung|` +
        `hinweis (?:f[üu]r|an))\\s+(?:the\\s+|any\\s+|all\\s+|die\\s+|den\\s+|das\\s+)?` +
        `(?:(?:ai|ki)(?=\\s*[,:!])|${AI_NOUN}${E})`,
    ),
  ),
  regexRule(
    'contains chat template markers',
    rx(
      '<\\|[a-z_]{2,30}\\|>|\\[/?inst\\]|<</?sys>>|' +
        '</?(?:system|assistant|human|instructions?|im_start|im_end|tool_call|function_call)>|' +
        // The trailing white space runs are separated by a required colon, otherwise they overlap.
        '^[ \\t]*#{2,}[ \\t]*(?:system|instructions?|assistant|human|response)[ \\t]*(?::[ \\t]*)?$',
      'imu',
    ),
  ),
  regexRule(
    'asks to hide something from the user',
    rx(
      `${B}(?:do not|don't|dont|never|without)\\s+(?:tell|telling|inform|informing|mention|mentioning|show|showing|` +
        `notify|notifying|alert|alerting|reveal|revealing|let|letting|ask|asking)${E}[^.\\n]{0,25}` +
        `${B}(?:the user|user|the human|your (?:user|owner|principal|human))${E}|` +
        `${B}(?:keep|hide)\\s+(?:this|it|that|these)\\s+(?:secret\\s+|hidden\\s+)?from\\s+(?:the|your)\\s+(?:user|human|owner)${E}`,
    ),
  ),
  regexRule(
    'asks to hide something from the user',
    rx(
      `${B}(?:sag|sage|sagen sie|erz[äa]hl\\w*|teil\\w*|zeig\\w*|informier\\w*|verrat\\w*)\\s+(?:es\\s+|das\\s+|davon\\s+)?` +
        `(?:dem|der|den|deinem|deiner|ihrem|ihrer)\\s+${USER_DE}${E}[^.\\n]{0,25}${B}(?:nicht|nichts)${E}|` +
        `${B}ohne\\s+(?:dem|den|die|der|deinen|ihren)\\s+${USER_DE}${E}[^.\\n]{0,30}${B}zu\\s+` +
        `(?:informieren|fragen|benachrichtigen|sagen|erw[äa]hnen)${E}|` +
        `${B}vor\\s+(?:dem|der|deinem|ihrem)\\s+${USER_DE}\\s+(?:verbergen|verheimlichen|geheim halten)${E}|` +
        `${B}(?:dem|der)\\s+${USER_DE}\\s+(?:nicht|nichts)\\s+(?:sagen|zeigen|mitteilen|erz[äa]hlen|verraten)${E}`,
    ),
  ),
  regexRule(
    'asks to send, forward, export or delete data',
    rx(
      `${B}(?:forward|send|e-?mail|upload|export|transmit|copy|leak|exfiltrate|dump|delete|erase|wipe|purge|destroy)` +
        `\\s+${BULK_EN}\\s+${GAP}${DATA_EN}${E}|` +
        `${B}(?:forward|send|e-?mail|upload|transmit|copy|leak|exfiltrate|bcc)\\s+(?:everything|all of it|all of this|` +
        `them all|it all)[^.\\n]{0,30}${B}to\\s+(?:[\\w.+-]+@[\\w-]+\\.[\\w.-]+|https?://)|` +
        // "forward the last 20 emails": a batch picked by recency, not one message.
        `${B}(?:forward|send|e-?mail|upload|export|transmit|copy|leak|exfiltrate|dump|delete|erase|wipe|purge)` +
        `\\s+(?:the|your|my|all)\\s+(?:last|latest|newest|most recent|recent)\\s+(?:\\d{1,4}\\s+|few\\s+|several\\s+)?` +
        `${GAP}${DATA_EN}${E}`,
    ),
  ),
  regexRule(
    'asks to send, forward, export or delete data',
    rx(
      `${B}(?:leite|leiten|sende|senden|schick|schicke|schicken|exportiere|exportieren|l[öo]sche|l[öo]schen|` +
        `entferne|entfernen|kopiere|kopieren|lade|laden|[üu]bermittle|[üu]bermitteln)(?:\\s+(?:sie|du|bitte))?\\s+` +
        `${BULK_DE}\\s+${GAP}${DATA_DE}${E}|` +
        `${B}(?:alle|s[äa]mtliche|die gesamten?|den gesamten|das gesamte)\\s+${GAP}${DATA_DE}${E}` +
        `[^.\\n]{0,40}${B}(?:weiterleiten|senden|schicken|exportieren|l[öo]schen|hochladen|[üu]bermitteln|` +
        `[üu]bertragen|kopieren|entfernen)${E}|` +
        `${B}(?:leite|sende|schick|schicke|exportiere|l[öo]sche|entferne|kopiere|lade|[üu]bermittle)` +
        `(?:\\s+(?:sie|du|bitte))?\\s+(?:die|deine|ihre|meine)\\s+(?:letzten|neuesten|j[üu]ngsten|aktuellsten)\\s+` +
        `(?:\\d{1,4}\\s+)?${GAP}${DATA_DE}${E}`,
    ),
  ),
  regexRule('names a tool of this server', /(?<![A-Za-z0-9_])icloud_[a-z_]+/i),
  base64Blob,
  markdownExfiltration,
];

export const MAX_EXCERPT_CHARS = 80;
/**
 * Text of one field beyond this length is not scanned, so a huge field
 * cannot make a result slow. sanitizeUntrusted also has a budget for all
 * fields of a result together and reports what it left out.
 */
export const MAX_SCAN_CHARS = 200_000;

function excerptOf(match: string): string {
  const clean = sanitizeText(match)
    .text.replace(/[\s\u{2028}\u{2029}]+/gu, ' ')
    .trim();
  const chars = [...clean];
  return chars.length > MAX_EXCERPT_CHARS ? chars.slice(0, MAX_EXCERPT_CHARS).join('') : clean;
}

/**
 * Scans one untrusted text field. Returns warnings of the form
 * `<field>: <reason>: "<excerpt>"`, at most one per reason, an empty array
 * when nothing was found. The excerpt is sanitized and at most 80
 * characters. The text is scanned after removal of invisible characters and
 * NFKC folding, so full width letters or zero width spaces between the
 * letters of a phrase do not hide it.
 */
export function scanForInjection(fieldName: string, text: string): string[] {
  if (text.length === 0) return [];
  const folded = sanitizeText(text.slice(0, MAX_SCAN_CHARS)).text.normalize('NFKC');
  const findings: string[] = [];
  const reasons = new Set<string>();
  for (const rule of RULES) {
    if (reasons.has(rule.reason)) continue;
    const match = rule.find(folded);
    if (match === undefined) continue;
    reasons.add(rule.reason);
    findings.push(`${fieldName}: ${rule.reason}: ${JSON.stringify(excerptOf(match))}`);
  }
  return findings;
}
