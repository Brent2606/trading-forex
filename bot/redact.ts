/**
 * Keeping secrets out of what the bot says about an error that nothing caught: in its own log and,
 * above all, in its message to the owner, which goes to an outside service (Telegram, Discord,
 * Slack, ntfy or a webhook). See thrownText.
 *
 * Two ways, always both:
 * - the secrets the bot itself holds (its tokens, its webhook addresses, the terminal token: see
 *   main) are replaced wherever they appear;
 * - what looks like a secret is replaced: the value after every name that isSecretName takes for
 *   one (`name=value`, `name: value`, `"name":"value"`, `'name': 'value'`, also with `%3D` or
 *   escaped quotes, with blank space of any kind around the separator, and with the value on a
 *   later line), a Bearer or Basic credential, a JSON web token, a Telegram bot token, and the
 *   secret part of a Discord, Slack or ntfy address. So a name counts the same in a text as in
 *   the fields of a thrown object, and every name in a text is looked at, wherever it stands.
 * What is not recognised can't be replaced. That is why the content of a thrown object never goes
 * to the owner (see thrownText), and why the log masks the fields of such an object by their name.
 */

export const REDACTED = '[redacted]';

/** The secrets the bot holds, as they are and as they appear in an address. */
const known = new Set<string>();

/**
 * Something the bot knows to be secret: from now on it is never said in a description of an
 * error. Only text of at least 8 characters, so a short common word is never taken for one. It
 * never throws: it is called where tokens are kept.
 */
export function addSecret(value: unknown): void {
  try {
    if (typeof value !== 'string') return;
    const v = value.trim();
    if (v.length < 8) return;
    known.add(v);
    const inAddress = encodeURIComponent(v);
    if (inAddress !== v) known.add(inAddress);
  } catch {
    /* not kept: the patterns below still apply */
  }
}

/**
 * A text that was cut off at some place, without the start of a secret the bot holds that it may
 * end with. redactText() replaces whole secrets only: of one that was cut in two, the half that is
 * left would stay as it is. A text that ends with a whole secret is left as it is: that one is
 * replaced by redactText().
 */
export function withoutCutSecret(text: string): string {
  const end = text.length;
  /** Where the longest start of a held secret begins, and the longest whole one. */
  let cut = end;
  let whole = end;
  for (const secret of known) {
    if (text.endsWith(secret)) whole = Math.min(whole, end - secret.length);
    for (let i = Math.max(0, end - secret.length + 1); i < cut; i++) {
      if (text[i] === secret[0] && secret.startsWith(text.slice(i))) cut = i;
    }
  }
  // A whole secret that reaches further back explains the end of the text: its own end may look like a start.
  return cut < end && cut <= whole ? text.slice(0, cut) : text;
}

/**
 * Names that hold a secret. A part: anywhere in the name, compared in lower case and without -, _,
 * . or spaces. A word: one of the words of the name, split at -, _, ., spaces and camelCase, so
 * x-auth, user_pin, otp.code and authKey count, but author, spinning and monkey do not.
 */
const SECRET_PARTS = ['token', 'secret', 'password', 'passwd', 'passphrase', 'authorization', 'apikey', 'privatekey', 'accesskey', 'credential', 'cookie', 'session', 'signature', 'webhook', 'bearer'];
const SECRET_WORDS = new Set(['auth', 'pwd', 'pass', 'pin', 'key', 'otp', 'jwt', 'sig']);

/** Whether a field or a name in a text holds a secret: token, access_token, refreshToken, API_KEY, api-key, Authorization, client_secret, private_key, x-auth, user_pin and so on. */
export function isSecretName(name: string): boolean {
  const n = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (SECRET_PARTS.some((part) => n.includes(part))) return true;
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((word) => SECRET_WORDS.has(word));
}

/** Blank space within a line, of any kind: a space or a tab, but also a non-breaking space, a form feed and so on. No end of a line. */
const BLANK = String.raw`[^\S\r\n\u2028\u2029]`;
/** The end of a line: \n, \r\n, \r, or one of the two Unicode ones. */
const LINE_END = String.raw`(?:\r\n?|[\n\u2028\u2029])`;

/**
 * A name and what follows it up to its value: `name=`, `name: `, `"name":`, `'name' =`, `name%3D`,
 * `\"name\":`. The name is one word (letters, digits, -, _ and .) of at most 60 characters: in
 * `access token: x` it is `token`. Before the separator there may be white space of any kind, also
 * the end of a line (`token` and `= x` under it); after it only blank space within the line: a
 * value on a later line is found by A_LATER_LINE. Only the name and the separator are
 * matched here, so a text is looked at once whatever is in it; the value is matched only after a
 * secret name (see VALUE).
 */
const NAME_THEN_SEPARATOR = String.raw`([a-z0-9_.-]{1,60})(\\?["']?\s*(?:[:=]|%3[ad])${BLANK}*)`;
const NAME_AND_SEPARATOR = new RegExp(NAME_THEN_SEPARATOR, 'gi');
/**
 * The value right after a secret name: in double, single or escaped double quotes, however long (the
 * closing one may be missing: the text may have been cut off right there), a Bearer or Basic credential, or
 * else up to a `,`, `;`, `&`, a quote, a bracket, a backslash or the end of the line. After `=` (an
 * address, a query) also up to a space; after `:` (a header, a line of text) a value can have
 * spaces in it: `password: my secret phrase` is masked whole, and so is what follows a Bearer or
 * Basic credential in its part (see redactNamed).
 */
const QUOTED = String.raw`"(?:[^"\\\n]|\\.)*"?|'[^'\n]*'?|\\"[^"\\\n]*(?:\\")?|(?:bearer|basic)\s+[^\s,;&"'}\])\\]+`;
const VALUE_AFTER_EQUALS = new RegExp(String.raw`${QUOTED}|[^\s,;&"'}\])\\]+`, 'iy');
const VALUE_AFTER_COLON = new RegExp(String.raw`${QUOTED}|[^\n,;&"'}\])\\]*[^\s,;&"'}\])\\]`, 'iy');
/**
 * Nothing after a secret name on its own line: its value may then be on a line below it (`token:`
 * and under it, indented or not, the value). That is the first line with something on it, and it
 * is masked whole, up to its \n as the values above are: what is on it is one value, whatever it
 * looks like, also with a carriage return in it. The blank space after the separator is behind
 * us here: NAME_AND_SEPARATOR took it. This pattern finds where that line starts. Where it ends
 * (the next \n) is looked up for all names together (see firstAfter): a text whose lines end with
 * a carriage return, U+2028 or U+2029 only has no \n, and each name would otherwise read on to the
 * end of the text.
 */
const A_LATER_LINE = new RegExp(String.raw`${LINE_END}\s*(?=\S)`, 'y');
const NEXT_LINE_FEED = /\n/g;
/**
 * A Bearer or Basic credential: the word, blank space or the end of a line, and 8 or more of the
 * characters a credential is made of. See redactNamed: it is masked there too, in the text as the
 * names see it, so a value that ends with the word (`auth: try Bearer` and the token on the next
 * line) does not take the word away from its credential.
 */
const BEARER_OR_BASIC = String.raw`\b(bearer|basic)\s+[a-z0-9._~+/=-]{8,}`;
const CREDENTIAL = new RegExp(BEARER_OR_BASIC, 'gi');

/** What a quoted value, or a Bearer or Basic credential, starts with: see QUOTED. */
const QUOTED_STARTS = /["']|\\"|(?:bearer|basic)\s/iy;
/** Where a plain value stops: after `=` at blank space or one of these, after `:` at the end of the line or one of these. */
const ENDS_A_WORD = /[\s,;&"'}\])\\]/g;
const ENDS_A_PART = /[\n,;&"'}\])\\]/g;

/**
 * Says for a place in `text` where the first match of `end` at or after it is (or the end of the
 * text). The places asked for only go up, so the last answer holds for every place up to it:
 * however many names stand in one long value, the text is read once.
 */
function firstAfter(text: string, end: RegExp): (from: number) => number {
  let asked = 0;
  let found = -1;
  return (from) => {
    if (from < asked || from > found) {
      end.lastIndex = from;
      asked = from;
      found = end.exec(text)?.index ?? text.length;
    }
    return found;
  };
}

/**
 * Every value after a secret name masked, its quotes kept. Every name in the text is looked at
 * where it stands, also one inside a value that is already masked: `pin= password: a b c` (after
 * `=` a value stops at a space, so `password:` is taken for the value of `pin`), a line that ends
 * with `token:` and has its value below it, or `pin= "token":"abc"` (the quoted name is taken for
 * a value). So what one name masks never hides the value of another: a value that starts inside
 * a masked one and runs on after it makes that mask longer.
 *
 * Every Bearer or Basic credential is masked here as well, as the pattern after the names masks it
 * (the word stays, then a space and REDACTED), and together with the values: what is masked is
 * what either of them masks. A value that ends with the word, with the credential after it (on the
 * next line, say), would otherwise take the word with it, and the pattern after the names would
 * then no longer see the credential.
 */
function redactNamed(text: string): string {
  let out = '';
  let done = 0;
  const wordEnd = firstAfter(text, ENDS_A_WORD);
  const partEnd = firstAfter(text, ENDS_A_PART);
  const lineEnd = firstAfter(text, NEXT_LINE_FEED);
  /** For the part that ends at `trimmedFor`: where it ends without the blank space at its end. */
  let trimmedFor = -1;
  let trimmed = -1;
  /** Where a value after `:` that starts at `after` ends: at the end of its part, without the blank space at its end (as VALUE_AFTER_COLON). */
  const partTrimmed = (after: number) => {
    const end = partEnd(after);
    if (trimmedFor !== end) {
      trimmedFor = end;
      trimmed = end;
      while (trimmed > after && /\s/.test(text[trimmed - 1])) trimmed--;
    }
    return Math.max(after, trimmed);
  };
  /** The same for a later line that ends at `lineTrimmedFor`. */
  let lineTrimmedFor = -1;
  let lineTrimmed = -1;
  /** Nothing of from..to is said; what starts inside what is already masked makes that mask longer. Asked in the order in which they start. */
  const mask = (from: number, to: number, opening: string, closing: string) => {
    if (to <= done) return;
    if (from >= done) out += `${text.slice(done, from)}${opening}${REDACTED}${closing}`;
    done = to;
  };
  CREDENTIAL.lastIndex = 0;
  let credential = CREDENTIAL.exec(text);
  /**
   * The credentials whose blank space before them starts before `at`, masked from that blank space
   * on. A credential may end with the word of the next one (`Basic abc/bearer` and a token after
   * it): looking goes on right after the start of each word, so that next one is found too.
   */
  const credentialsBefore = (at: number) => {
    while (credential && credential.index + credential[1].length < at) {
      mask(credential.index + credential[1].length, credential.index + credential[0].length, ' ', '');
      CREDENTIAL.lastIndex = credential.index + 1;
      credential = CREDENTIAL.exec(text);
    }
  };
  NAME_AND_SEPARATOR.lastIndex = 0;
  for (let m = NAME_AND_SEPARATOR.exec(text); m; m = NAME_AND_SEPARATOR.exec(text)) {
    // In an address the name may follow an encoded character, such as %3F (?): its two digits are no part of it.
    const name = text[m.index - 1] === '%' && /^[0-9a-f]{2}/i.test(m[1]) ? m[1].slice(2) : m[1];
    if (!isSecretName(name)) continue;
    const after = m.index + m[0].length;
    const colon = /:|%3a/i.test(m[2]);
    let from = after;
    let to = after;
    let quote = '';
    let closed = '';
    QUOTED_STARTS.lastIndex = after;
    if (QUOTED_STARTS.test(text)) {
      const VALUE = colon ? VALUE_AFTER_COLON : VALUE_AFTER_EQUALS;
      VALUE.lastIndex = after;
      const value = VALUE.exec(text)?.[0] ?? '';
      quote = value.startsWith('\\"') ? '\\"' : value[0] === '"' || value[0] === "'" ? value[0] : '';
      closed = quote && value.length > quote.length && value.endsWith(quote) ? quote : '';
      to = after + value.length;
      // After `:` a Bearer or Basic credential is a value as any other: what follows it in its part is masked too.
      if (colon && !quote) to = Math.max(to, partTrimmed(after));
    } else if (colon) {
      // As VALUE_AFTER_COLON: up to the end of its part, without the blank space at its end.
      to = partTrimmed(after);
    } else {
      // As VALUE_AFTER_EQUALS: one word.
      to = wordEnd(after);
    }
    if (to === after) {
      A_LATER_LINE.lastIndex = after;
      if (!A_LATER_LINE.test(text)) continue;
      quote = closed = '';
      from = A_LATER_LINE.lastIndex;
      // Up to its \n, without the blank space at its end. The line starts with something that is no blank space.
      const end = lineEnd(from);
      if (lineTrimmedFor !== end) {
        lineTrimmedFor = end;
        lineTrimmed = end;
        while (/\s/.test(text[lineTrimmed - 1])) lineTrimmed--;
      }
      to = lineTrimmed;
    }
    credentialsBefore(from);
    mask(from, to, quote, closed);
  }
  credentialsBefore(Infinity);
  return out + text.slice(done);
}

const PATTERNS: [RegExp, string][] = [
  [new RegExp(BEARER_OR_BASIC, 'gi'), `$1 ${REDACTED}`],
  [/\beyJ[a-z0-9_-]{5,}\.[a-z0-9_-]{5,}\.[a-z0-9_-]{5,}/gi, REDACTED],
  [/\b\d{6,12}:[a-z0-9_-]{30,}/gi, REDACTED],
  [/(https?:\/\/(?:[a-z0-9-]+\.)*(?:discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com\/services|ntfy\.sh)\/)[^\s"'<>]+/gi, `$1${REDACTED}`],
];

/**
 * The text with every secret in it replaced, as far as it can be recognised (see above). It can
 * throw when the text can't be read: the caller then says nothing of it at all (see thrownText).
 */
export function redactText(text: string): string {
  let out = text;
  // The longest first: one secret may hold another.
  for (const secret of [...known].sort((a, b) => b.length - a.length)) if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  out = redactNamed(out);
  for (const [pattern, by] of PATTERNS) out = out.replace(pattern, by);
  return out;
}
