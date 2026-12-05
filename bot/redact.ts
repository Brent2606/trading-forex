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
 *   escaped quotes), a Bearer or Basic credential, a JSON web token, a Telegram bot token, and the
 *   secret part of a Discord, Slack or ntfy address. So a name counts the same in a text as in
 *   the fields of a thrown object.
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

/**
 * A name and what follows it up to its value: `name=`, `name: `, `"name":`, `'name' =`, `name%3D`,
 * `\"name\":`. The name is one word (letters, digits, -, _ and .) of at most 60 characters: in
 * `access token: x` it is `token`. Only the name and the separator are matched here, so a text is
 * looked at once whatever is in it; the value is matched only after a secret name (see VALUE).
 */
const NAME_AND_SEPARATOR = /([a-z0-9_.-]{1,60})(\\?["']?[ \t]*(?:[:=]|%3[ad])[ \t]*)/gi;
/**
 * The value right after a secret name: in double, single or escaped double quotes, however long (the
 * closing one may be missing: the text may have been cut off right there), a Bearer or Basic credential, or
 * else up to a `,`, `;`, `&`, a quote, a bracket, a backslash or the end of the line. After `=` (an
 * address, a query) also up to a space; after `:` (a header, a line of text) a value can have
 * spaces in it: `password: my secret phrase` is masked whole.
 */
const QUOTED = String.raw`"(?:[^"\\\n]|\\.)*"?|'[^'\n]*'?|\\"[^"\\\n]*(?:\\")?|(?:bearer|basic)\s+[^\s,;&"'}\])\\]+`;
const VALUE_AFTER_EQUALS = new RegExp(String.raw`${QUOTED}|[^\s,;&"'}\])\\]+`, 'iy');
const VALUE_AFTER_COLON = new RegExp(String.raw`${QUOTED}|[^\n,;&"'}\])\\]*[^\s,;&"'}\])\\]`, 'iy');
/**
 * Nothing after a secret name on its own line: its value may then be on a line below it (`token:`
 * and under it, indented or not, the value). That is the first line with something on it, and it
 * is masked whole: what is on it is one value, whatever it looks like. Each part of the pattern
 * takes what the part before it can't, so this too looks at a text only once.
 */
const VALUE_ON_A_LATER_LINE = /[^\S\r\n]*(?:\r\n?|\n)\s*(?=\S)([^\r\n]*)/y;

/**
 * A masked value may itself end with a name and a separator: `pin= password: a b c` (after `=` a
 * value stops at a space, so `password:` is taken for it), or a line that ends with `token:` and
 * has its value below it. That name is looked at next, so its own value is masked too. This says
 * where such a name starts in `text` from `from` to `to`, or `to` when there is none. It reads
 * back from the end, in the order of NAME_AND_SEPARATOR, and never further than it has to.
 */
function nameAtTheEnd(text: string, from: number, to: number): number {
  let i = to;
  const blanks = () => {
    while (i > from && (text[i - 1] === ' ' || text[i - 1] === '\t')) i--;
  };
  blanks();
  if (i > from && (text[i - 1] === ':' || text[i - 1] === '=')) i--;
  else if (i - 3 >= from && /^%3[ad]$/i.test(text.slice(i - 3, i))) i -= 3;
  else return to;
  blanks();
  if (i > from && (text[i - 1] === '"' || text[i - 1] === "'")) i--;
  if (i > from && text[i - 1] === '\\') i--;
  const end = i;
  while (i > from && end - i < 60 && /[a-z0-9_.-]/i.test(text[i - 1])) i--;
  return i < end ? i : to;
}

/** Every value after a secret name masked, its quotes kept. Any other name is passed over, and so is what follows it, which is looked at for names in turn (`url: https://x?token=…`). */
function redactNamed(text: string): string {
  let out = '';
  let done = 0;
  /** `text` from `from` to `to` is a value: it is masked, and looking goes on after it, or at the name it ends with. */
  const mask = (from: number, to: number, before = '', after = ''): void => {
    out += `${text.slice(done, from)}${before}${REDACTED}${after}`;
    done = to;
    NAME_AND_SEPARATOR.lastIndex = nameAtTheEnd(text, from, to);
  };
  NAME_AND_SEPARATOR.lastIndex = 0;
  for (let m = NAME_AND_SEPARATOR.exec(text); m; m = NAME_AND_SEPARATOR.exec(text)) {
    // In an address the name may follow an encoded character, such as %3F (?): its two digits are no part of it.
    const name = text[m.index - 1] === '%' && /^[0-9a-f]{2}/i.test(m[1]) ? m[1].slice(2) : m[1];
    if (!isSecretName(name)) continue;
    // Never before what is already masked: a name at the end of a masked value ends where that value ends, or after it.
    const after = Math.max(done, m.index + m[0].length);
    const VALUE = /:|%3a/i.test(m[2]) ? VALUE_AFTER_COLON : VALUE_AFTER_EQUALS;
    VALUE.lastIndex = after;
    const value = VALUE.exec(text)?.[0];
    if (value) {
      const quote = value.startsWith('\\"') ? '\\"' : value[0] === '"' || value[0] === "'" ? value[0] : '';
      const closed = quote && value.length > quote.length && value.endsWith(quote) ? quote : '';
      mask(after, after + value.length, quote, closed);
      continue;
    }
    VALUE_ON_A_LATER_LINE.lastIndex = after;
    const line = VALUE_ON_A_LATER_LINE.exec(text)?.[1];
    if (!line) continue;
    const from = VALUE_ON_A_LATER_LINE.lastIndex - line.length;
    mask(from, from + line.trimEnd().length);
  }
  return out + text.slice(done);
}

const PATTERNS: [RegExp, string][] = [
  [/\b(bearer|basic)\s+[a-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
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
