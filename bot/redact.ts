/**
 * Keeping secrets out of what the bot says about an error that nothing caught: in its own log and,
 * above all, in its message to the owner, which goes to an outside service (Telegram, Discord,
 * Slack, ntfy or a webhook). See thrownText.
 *
 * Two ways, always both:
 * - the secrets the bot itself holds (its tokens, its webhook addresses, the terminal token: see
 *   main) are replaced wherever they appear;
 * - what looks like a secret is replaced: the value after a name such as token, secret, password,
 *   api key or authorization (`name=value`, `name: value`, `"name":"value"`), a Bearer or Basic
 *   credential, a JSON web token, a Telegram bot token, and the secret part of a Discord, Slack or
 *   ntfy address.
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

/** Names of fields that hold a secret, compared in lower case and without -, _, . or spaces: a part of the name, or the whole name. */
const SECRET_PARTS = ['token', 'secret', 'password', 'passwd', 'passphrase', 'authorization', 'apikey', 'privatekey', 'accesskey', 'credential', 'cookie', 'session', 'signature', 'webhook', 'bearer'];
const SECRET_NAMES = new Set(['auth', 'pwd', 'pass', 'pin', 'key', 'otp', 'jwt', 'sig']);

/** Whether a field with this name holds a secret: token, access_token, refreshToken, API_KEY, api-key, Authorization, client_secret, private_key and so on. */
export function isSecretName(name: string): boolean {
  const n = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SECRET_NAMES.has(n) || SECRET_PARTS.some((part) => n.includes(part));
}

/**
 * The value after a secret name. The name is the anchor, and what may come between it and `=` or
 * `:` is bounded, so this stays quick on any text. A quoted value may miss its closing quote (the
 * text may have been cut off right there).
 */
const NAMED_VALUE = new RegExp(
  String.raw`((?:token|secret|passw(?:or)?d|passphrase|api[-_.]?key|private[-_.]?key|access[-_.]?key|authorization|credentials?|cookie|signature)[a-z0-9_-]{0,40}["']?\s*[:=]\s*)` +
    String.raw`("(?:[^"\\\n]|\\.){0,2000}"?|'[^'\n]{0,2000}'?|(?:bearer|basic)\s+[^\s,;&"'}\])]+|[^\s,;&"'}\])]+)`,
  'gi',
);
const PATTERNS: [RegExp, string][] = [
  [NAMED_VALUE, `$1${REDACTED}`],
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
  for (const [pattern, by] of PATTERNS) out = out.replace(pattern, by);
  return out;
}
