import { describe, expect, it } from 'vitest';
import { addSecret, isSecretName, REDACTED, redactText, withoutCutSecret } from '../bot/redact';
import { STACK_LIMIT, TEXT_LIMIT, thrownText, TRUNCATED } from '../bot/thrown';

/**
 * What the crash handler says about what was thrown (see bot/main.ts). Whatever it is, the answer is
 * a text, never longer than its limit, with every secret that can be recognised masked, and
 * describing it never throws: the crash handler has to go on.
 */

/** Both kinds of description, each checked for what holds for all of them. */
function both(e: unknown): { log: string; owner: string } {
  const log = thrownText(e, 'log');
  const owner = thrownText(e, 'owner');
  for (const t of [log, owner]) {
    expect(typeof t).toBe('string');
    expect(t.length).toBeGreaterThan(0);
  }
  expect(log.length).toBeLessThanOrEqual(STACK_LIMIT);
  expect(owner.length).toBeLessThanOrEqual(TEXT_LIMIT);
  return { log, owner };
}

/** A Proxy whose every trap throws. */
const hostile = () =>
  new Proxy(
    {},
    {
      get() {
        throw new Error('no property');
      },
      getPrototypeOf() {
        throw new Error('no prototype');
      },
      ownKeys() {
        throw new Error('no keys');
      },
      getOwnPropertyDescriptor() {
        throw new Error('no descriptor');
      },
      has() {
        throw new Error('no has');
      },
    },
  );

describe('thrownText: what was thrown, as text', () => {
  it('an Error: its stack for the log, its message for the owner', () => {
    const e = new Error('a crash made by the test');
    expect(thrownText(e, 'log')).toBe(e.stack);
    expect(thrownText(e, 'log')).toMatch(/^Error: a crash made by the test\n {4}at /);
    expect(thrownText(e)).toBe('a crash made by the test');
    expect(thrownText(new TypeError('x is not a function'))).toBe('x is not a function');
  });

  it('an Error without a stack, without a message, or whose stack or message is no text', () => {
    const noStack = new Error('no stack');
    noStack.stack = undefined;
    expect(thrownText(noStack, 'log')).toBe('no stack');
    expect(thrownText(new RangeError(''))).toBe('RangeError');
    const odd = new Error('message');
    Object.defineProperty(odd, 'stack', { value: 42 });
    expect(thrownText(odd, 'log')).toBe('message');
  });

  it.each([
    ['null', null, 'null'],
    ['undefined', undefined, 'undefined'],
    ['a string', 'tekst', 'tekst'],
    ['an empty string', '', 'an empty string'],
    ['a number', 123, '123'],
    ['NaN', Number.NaN, 'NaN'],
    ['a boolean', false, 'false'],
    ['a bigint', 10n, '10'],
    ['a symbol', Symbol('why'), 'Symbol(why)'],
    ['a function', () => 1, 'a function'],
  ])('%s', (_name, value, text) => {
    expect(both(value)).toEqual({ log: text, owner: text });
  });

  it.each([
    ['a plain object', { code: 7, where: 'test' }, 'a thrown object (code 7)', 'a thrown object: {"code":7,"where":"test"}'],
    ['an object with a message', { message: 'it went wrong' }, 'a thrown object', 'a thrown object: {"message":"it went wrong"}'],
    ['an object with an error code', { code: 'ECONNRESET', host: 'x' }, 'a thrown object (code ECONNRESET)', 'a thrown object: {"code":"ECONNRESET","host":"x"}'],
    ['an object without a prototype', Object.create(null) as object, 'a thrown object', 'a thrown object: {}'],
    ['an array', [1, 'two'], 'a thrown array', 'a thrown array: [1,"two"]'],
  ])('%s: the owner hears only that it was one, the log gets its fields', (_name, value, owner, log) => {
    expect(both(value)).toEqual({ log, owner });
  });

  it('an Error of another realm: as any Error', async () => {
    const { runInNewContext } = await import('node:vm');
    const e = runInNewContext('new Error("from another realm")') as unknown;
    expect(thrownText(e)).toBe('from another realm');
    expect(thrownText(e, 'log')).toMatch(/^Error: from another realm\n/);
  });
});

describe('V-01: every description is bounded, and so is the work for it', () => {
  const ends = (t: string, limit: number) => {
    expect(t.length).toBe(limit);
    expect(t.endsWith(TRUNCATED)).toBe(true);
  };

  it('an Error with a stack of 3 MB: at most 8000 characters in the log, 1000 for the owner', () => {
    const e = new Error('short message');
    e.stack = `Error: short message\n${'    at somewhere (file.js:1:1)\n'.repeat(100_000)}`;
    expect(e.stack.length).toBeGreaterThan(3_000_000);
    ends(thrownText(e, 'log'), STACK_LIMIT);
    expect(thrownText(e)).toBe('short message');
  });

  it('an Error with a message of 3 MB: cut off in the log and for the owner', () => {
    const e = new Error('H'.repeat(3_000_000));
    ends(thrownText(e, 'log'), STACK_LIMIT);
    ends(thrownText(e), TEXT_LIMIT);
    e.stack = undefined;
    ends(thrownText(e, 'log'), TEXT_LIMIT);
  });

  it('a text of 3 MB: at most 1000 characters', () => {
    const s = 'S'.repeat(3_000_000);
    ends(thrownText(s), TEXT_LIMIT);
    ends(thrownText(s, 'log'), TEXT_LIMIT);
  });

  it('an object with very large content: at most 1000 characters, and only a bounded part of it is read', () => {
    const big: Record<string, string> = {};
    for (let i = 0; i < 50_000; i++) big[`field${i}`] = 'x'.repeat(100);
    const t0 = performance.now();
    const t = thrownText(big, 'log');
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(t.length).toBeLessThanOrEqual(TEXT_LIMIT);
    expect(t).toMatch(/^a thrown object: \{"field0":"x{100}","field1":/);
    expect(thrownText(big)).toBe('a thrown object');
    // Of a long array only the first items are looked at: a Proxy counts what is asked of it.
    let asked = 0;
    const counted = new Proxy(new Array(1_000_000).fill('item'), {
      getOwnPropertyDescriptor(target, key) {
        asked++;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(thrownText(counted, 'log')).toMatch(/^a thrown array: \["item","item",.*"… 999980 more"\]$/);
    expect(asked).toBeLessThanOrEqual(20);
  });

  it('an extremely deep object: four levels, quickly, and no error', () => {
    let deep: Record<string, unknown> = {};
    const top = deep;
    for (let i = 0; i < 200_000; i++) {
      deep.next = {};
      deep = deep.next as Record<string, unknown>;
    }
    const t0 = performance.now();
    const t = thrownText(top, 'log');
    expect(performance.now() - t0).toBeLessThan(200);
    expect(t).toBe('a thrown object: {"next":{"next":{"next":{"next":"[…]"}}}}');
  });

  it('a circular object: said once, then "[circular]"', () => {
    const o: Record<string, unknown> = { name: 'loop' };
    o.self = o;
    expect(both(o)).toEqual({ owner: 'a thrown object', log: 'a thrown object: {"name":"loop","self":"[circular]"}' });
  });

  it('a Proxy whose every trap throws: a text, and no error', () => {
    expect(() => thrownText(hostile(), 'log')).not.toThrow();
    expect(both(hostile())).toEqual({ owner: 'a thrown object', log: 'a thrown object: "[unreadable]"' });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(both(revoked.proxy)).toEqual({ owner: 'a thrown object', log: 'a thrown object: "[unreadable]"' });
  });

  it('a stack whose getter throws: the message instead', () => {
    const e = new Error('the message is fine');
    Object.defineProperty(e, 'stack', {
      get() {
        throw new Error('no stack');
      },
    });
    expect(both(e)).toEqual({ log: 'the message is fine', owner: 'the message is fine' });
    const all = new Error('x');
    for (const key of ['stack', 'message', 'name']) {
      Object.defineProperty(all, key, {
        get() {
          throw new Error(`no ${key}`);
        },
      });
    }
    expect(both(all)).toEqual({ log: 'an error without a message', owner: 'an error without a message' });
  });

  it('no getter of a thrown object is run, and no toJSON is called', () => {
    let ran = 0;
    const o = {
      get value() {
        ran++;
        return 'from a getter';
      },
      toJSON() {
        ran++;
        return 'from toJSON';
      },
    };
    expect(thrownText(o, 'log')).toBe('a thrown object: {"value":"[getter]","toJSON":"a function"}');
    expect(ran).toBe(0);
  });

  it('a bigint of a million digits: not even turned into text', () => {
    expect(both(10n ** 1_000_000n)).toEqual({ log: 'a bigint of more than 1000 digits', owner: 'a bigint of more than 1000 digits' });
  });
});

describe('V-02: no secret in what is said about an error', () => {
  /** Made up for these tests. Built from parts, so none of them is in this file as a whole. */
  const S = (n: string) => ['SECRET', n, 'abcdefgh'].join('-');
  const none = (t: string) => expect(t).not.toMatch(/SECRET-/);

  it('an object with token: masked in the log, and the owner hears nothing of its content', () => {
    const { log, owner } = both({ token: S('T1') });
    expect([log, owner]).toEqual([`a thrown object: {"token":"${REDACTED}"}`, 'a thrown object']);
  });

  it('an object with access_token and refresh_token', () => {
    const { log, owner } = both({ access_token: S('A1'), refresh_token: S('R1'), expires_in: 3600 });
    expect(log).toBe(`a thrown object: {"access_token":"${REDACTED}","refresh_token":"${REDACTED}","expires_in":3600}`);
    none(owner);
  });

  it('a nested object with password', () => {
    expect(thrownText({ user: 'demo', login: { password: S('P1') } }, 'log')).toBe(`a thrown object: {"user":"demo","login":{"password":"${REDACTED}"}}`);
  });

  it('an array of objects with secrets in them', () => {
    const { log, owner } = both([{ apiKey: S('K1') }, { secret: S('K2'), ok: true }]);
    expect(log).toBe(`a thrown array: [{"apiKey":"${REDACTED}"},{"secret":"${REDACTED}","ok":true}]`);
    expect(owner).toBe('a thrown array');
  });

  it.each(['API_KEY', 'api-key', 'apiKey', 'Authorization', 'x-api-key', 'X-Auth-Token', 'client_secret', 'private_key', 'PRIVATE-KEY', 'accessToken', 'Refresh.Token', 'passwd', 'Cookie', 'auth', 'pin'])('the name %s', (name) => {
    expect(isSecretName(name)).toBe(true);
    const log = thrownText({ [name]: S('N1') }, 'log');
    none(log);
    expect(log).toContain(REDACTED);
  });

  it.each(['harmless', 'code', 'message', 'symbol', 'balance', 'units', 'author', 'keyboard', 'monkey'])('the name %s holds no secret', (name) => {
    expect(isSecretName(name)).toBe(false);
  });

  it('a harmless field next to a secret one: the one is said, the other masked', () => {
    expect(thrownText({ harmless: 'visible', password: S('H1') }, 'log')).toBe(`a thrown object: {"harmless":"visible","password":"${REDACTED}"}`);
  });

  it('a circular object with a secret in it', () => {
    const o: Record<string, unknown> = { token: S('C1') };
    o.again = o;
    const { log } = both(o);
    expect(log).toBe(`a thrown object: {"token":"${REDACTED}","again":"[circular]"}`);
  });

  it('a Proxy or getter that throws, next to a secret', () => {
    const o = {
      secret: S('G1'),
      get broken(): string {
        throw new Error('no');
      },
      inner: hostile(),
    };
    const { log } = both(o);
    expect(log).toBe(`a thrown object: {"secret":"${REDACTED}","broken":"[getter]","inner":"[unreadable]"}`);
  });

  it('secrets in the text of an Error, in its stack, and in a thrown text', () => {
    const e = new Error(`request failed: access_token=${S('E1')}&x=1, Authorization: Bearer ${S('E2')}, {"refreshToken":"${S('E3')}"}, password: '${S('E4')}'`);
    const { log, owner } = both(e);
    for (const t of [log, owner]) {
      none(t);
      expect(t).toContain(`access_token=${REDACTED}&x=1`);
      expect(t).toContain(`Authorization: ${REDACTED}`);
    }
    none(thrownText(`token: ${S('E5')}`));
    none(thrownText({ url: `https://example.test/?token=${S('E6')}&page=2` }, 'log'));
    expect(thrownText({ url: `https://example.test/?token=${S('E6')}&page=2` }, 'log')).toContain(`token=${REDACTED}&page=2`);
  });

  it('a secret the bot holds is masked wherever it is, also without a name in front of it', () => {
    const held = S('KNOWN1');
    addSecret(held);
    none(thrownText(new Error(`cTrader said no to ${held}`)));
    none(thrownText(new Error(`cTrader said no to ${held}`), 'log'));
    none(thrownText({ note: `refused ${held}` }, 'log'));
    // Also as it appears in an address.
    const spaced = `${S('KNOWN2')} with/slash`;
    addSecret(spaced);
    none(thrownText(`https://example.test/${encodeURIComponent(spaced)}`));
    // A short value is never taken for a secret: it could be a common word.
    addSecret('demo');
    expect(thrownText('demo account')).toBe('demo account');
  });

  it('well-known kinds of secret: a JSON web token, a Telegram bot token, a Discord or Slack webhook address', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwcm9iZSJ9.c2lnbmF0dXJlc2lnbmF0dXJl';
    const telegram = '123456789:made_up_telegram_token_for_this_test';
    const discord = 'https://discord.com/api/webhooks/123456789/abcdefghijklmnopqrstuvwxyz';
    const slack = 'https://hooks.slack.com/services/T000/B000/abcdefghijklmnop';
    const t = thrownText(new Error(`${jwt} ${telegram} ${discord} ${slack}`));
    for (const secret of [jwt, telegram, 'abcdefghijklmnopqrstuvwxyz', 'abcdefghijklmnop']) expect(t).not.toContain(secret);
    expect(t).toContain('https://discord.com/api/webhooks/[redacted]');
  });

  it('a secret that runs across the limit is still masked whole', () => {
    const held = S('EDGE');
    const e = new Error(`${'x'.repeat(TEXT_LIMIT - 10)}${held}`);
    none(thrownText(e));
    addSecret(held);
    none(thrownText(e));
    expect(thrownText(`${'y'.repeat(TEXT_LIMIT - 20)} token=${S('EDGE2')}`)).not.toMatch(/SECRET-EDGE2/);
  });

  it('when masking itself fails, nothing of it is said: not even what was not secret', () => {
    const replace = String.prototype.replace;
    String.prototype.replace = () => {
      throw new Error('replace fails in this test');
    };
    let said: string[] = [];
    try {
      said = [thrownText(new Error(`token=${S('F1')}`)), thrownText(new Error(`token=${S('F1')}`), 'log'), thrownText({ token: S('F2') }, 'log'), thrownText(`token=${S('F3')}`)];
    } finally {
      // Checked only after this: the test runner itself needs replace.
      String.prototype.replace = replace;
    }
    expect(said).toEqual(Array(4).fill('an error that can not be described safely'));
  });

  it('redactText leaves ordinary error messages as they are', () => {
    for (const text of ['ECONNRESET: socket hang up', 'cTrader session closed: Trading waits', 'Cannot read properties of null (reading "stack")', 'Could not save state: EACCES: permission denied, open \'neonfx-state.json\'']) {
      expect(redactText(text)).toBe(text);
    }
  });
});

describe('A: every name that isSecretName takes for a secret, also in free text', () => {
  /** Made up for these tests. */
  const V = 'MY_SECRET_VALUE';
  const said = (text: string) => [redactText(text), thrownText(new Error(text)), thrownText(new Error(text), 'log'), thrownText(text)];

  it.each([
    ['auth=MY_SECRET_VALUE', 'auth=[redacted]'],
    ['session: MY_SECRET_VALUE', 'session: [redacted]'],
    ['"webhook": "MY_SECRET_VALUE"', '"webhook": "[redacted]"'],
    ['pin=12345678', 'pin=[redacted]'],
    ['key: MY_SECRET_VALUE', 'key: [redacted]'],
    ['otp=MY_SECRET_VALUE', 'otp=[redacted]'],
    ['jwt=MY_SECRET_VALUE', 'jwt=[redacted]'],
    ['sig: MY_SECRET_VALUE', 'sig: [redacted]'],
  ])('%s', (text, masked) => {
    expect(redactText(text)).toBe(masked);
    for (const t of said(text)) {
      expect(t).not.toContain(V);
      expect(t).not.toContain('12345678');
    }
  });

  const NAMES = ['auth', 'session', 'webhook', 'pin', 'key', 'otp', 'jwt', 'sig', 'pwd', 'pass', 'token', 'secret', 'password', 'cookie', 'signature', 'credentials'];
  /** Each way a name and a value can be written: separator, quotes, case, and words around the name. */
  const FORMS: [string, (name: string) => string][] = [
    ['name=value', (n) => `${n}=${V}`],
    ['name: value', (n) => `${n}: ${V}`],
    ['name = value', (n) => `${n} = ${V}`],
    ['name:value', (n) => `${n}:${V}`],
    ['JSON', (n) => `{"${n}":"${V}","user":"bob"}`],
    ['JSON with spaces', (n) => `{"${n}": "${V}"}`],
    ['single quotes', (n) => `{'${n}': '${V}'}`],
    ['escaped JSON', (n) => `{\\"${n}\\":\\"${V}\\"}`],
    ['upper case', (n) => `${n.toUpperCase()}=${V}`],
    ['capitalised, colon', (n) => `${n[0].toUpperCase()}${n.slice(1)}: ${V}`],
    ['with a hyphen', (n) => `x-${n}=${V}`],
    ['with an underscore', (n) => `user_${n}: ${V}`],
    ['with a dot', (n) => `config.${n}=${V}`],
    ['in camelCase', (n) => `my${n[0].toUpperCase()}${n.slice(1)}=${V}`],
    ['in an address', (n) => `https://example.test/path?page=2&${n}=${V}&x=1`],
    ['URL-encoded', (n) => `next=%2Fhome%3F${n}%3D${V}`],
    ['after words', (n) => `the request failed because the ${n}: ${V} was refused`],
    ['quoted with spaces', (n) => `${n}: "${V} AND MORE"`],
    ['unquoted with spaces after a colon', (n) => `${n}: ${V} AND MORE, then this`],
    ['in a stack', (n) => `Error: start failed (${n}=${V})\n    at connect (file.js:10:5)`],
  ];
  for (const [form, write] of FORMS) {
    it.each(NAMES)(`%s, written as ${form}`, (name) => {
      const text = write(name);
      for (const t of said(text)) {
        expect(t).not.toContain(V);
        // A value with spaces in it is masked whole, not only its first word.
        expect(t).not.toContain('AND MORE');
        expect(t).toContain('[redacted]');
      }
    });
  }

  it('a value with spaces after a colon is masked to the end of its part, not further', () => {
    expect(redactText('password: my secret phrase, user: bob')).toBe('password: [redacted], user: bob');
    expect(redactText('session: abc\n    at next (file.js:1:1)')).toBe('session: [redacted]\n    at next (file.js:1:1)');
    expect(redactText(`key=${V} and more`)).toBe('key=[redacted] and more');
  });

  it.each([
    'author: Jane Doe',
    'monkey=banana',
    'keyboard: us',
    'spinning: yes',
    'passed: 5 of 6',
    'pinned: true',
    'signal: SIGTERM',
    'sigma: 0.5',
    'design: final',
    'jwtlib: loaded',
    'Error: something failed',
    'TypeError: x is not a function',
    '    at Object.<anonymous> (/app/bot/main.ts:10:5)',
    'started at 12:30:45',
    'cTrader session closed: Trading waits: this bot can not check now that it still owns its data folder',
    "Could not save state: EACCES: permission denied, open 'neonfx-state.json'",
    'https://example.com:8080/path?page=2',
    'The new cTrader token pair is saved',
    'a key pair was made',
    'ECONNRESET: socket hang up',
    'The bot is paused: no broker is set up',
  ])('left as it is: %s', (text) => {
    expect(redactText(text)).toBe(text);
    expect(thrownText(new Error(text))).toBe(text);
  });

  it('a long value, and a value at the limit, stay masked', () => {
    const long = 'L'.repeat(5000);
    for (const t of said(`key=${long}`)) expect(t).not.toMatch(/LLLL/);
    for (const t of said(`session: "${long}"`)) expect(t).not.toMatch(/LLLL/);
    // The name right before the limit of what is said: the value after it is still masked whole.
    for (const t of said(`${'x'.repeat(TEXT_LIMIT - 12)} auth=${'S'.repeat(400)}`)) expect(t).not.toMatch(/SS/);
    for (const t of said(`${'x'.repeat(TEXT_LIMIT - 3)} pin=${'7'.repeat(50)}`)) expect(t).not.toMatch(/77/);
    // Many names in a row: still quick.
    const many = 'key=a '.repeat(2000);
    const t0 = performance.now();
    expect(redactText(many)).not.toContain('key=a');
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it('isSecretName: the short names count as a word of a name, not as a part of a word', () => {
    for (const name of ['auth', 'x-auth', 'AUTH_HEADER', 'authKey', 'user_pin', 'PIN', 'otp.code', 'jwt', 'my-jwt', 'sig', 'api_sig', 'key', 'Key', 'pwd', 'pass', 'session_id', 'webhookUrl']) expect([name, isSecretName(name)]).toEqual([name, true]);
    for (const name of ['author', 'monkey', 'keyboard', 'spinning', 'pinned', 'passed', 'signal', 'sigma', 'design', 'jwtlib', 'code', 'message']) expect([name, isSecretName(name)]).toEqual([name, false]);
  });
});

describe('F-01: of a text that was cut off, no part of a secret is said', () => {
  /** How far past its limit a text is looked at (MARGIN in bot/thrown.ts). */
  const MARGIN = 256;
  /** Made up for these tests and built from parts. It starts with HELD: no other text here has a capital H in it. */
  const held = (n: string, length = 90) => ['HELD', n, 'q7w3'.repeat(length)].join('-').slice(0, length);
  /** What is said of `text`, each way that says at most `limit` of it. For the stack limit: as the stack of an Error, in the log. */
  const saidAt = (text: string, limit: number): string[] => {
    if (limit === TEXT_LIMIT) return [thrownText(text), thrownText(text, 'log'), thrownText(new Error(text))];
    const e = new Error('short');
    e.stack = text;
    return [thrownText(e, 'log')];
  };
  /**
   * A long text of which `limit + MARGIN` characters are looked at, with `secret` placed so that
   * exactly `inside` of its characters are among them. First comes a value of `masked` characters
   * that is masked, so all that follows moves up (by 690 characters, unless said otherwise): what
   * is cut is then within the limit.
   */
  const cutAt = (limit: number, secret: string, inside: number, masked = 700): string => {
    const first = masked ? `token=${'T'.repeat(masked)} ` : '';
    return `${first}${'x'.repeat(limit + MARGIN - inside - first.length - 1)} ${secret} ${'z'.repeat(2000)}`;
  };
  /** Nothing of a held secret, within the limit, and said to be cut off. */
  const clean = (t: string, limit: number) => {
    expect(t).not.toMatch(/H/);
    expect(t.length).toBeLessThanOrEqual(limit);
    expect(t.endsWith(TRUNCATED)).toBe(true);
  };

  it.each([TEXT_LIMIT, STACK_LIMIT])('a secret the bot holds, cut at any place, after a value that is masked (%i are said)', (limit) => {
    const secret = held('CUT');
    addSecret(secret);
    for (let inside = 1; inside < secret.length; inside++) for (const t of saidAt(cutAt(limit, secret, inside), limit)) clean(t, limit);
    // All of it is looked at: masked as any secret.
    for (const t of saidAt(cutAt(limit, secret, secret.length), limit)) clean(t, limit);
  });

  it.each([TEXT_LIMIT, STACK_LIMIT])('a held secret that is longer than what is looked at past the limit (%i are said)', (limit) => {
    const secret = held('LONG', 600);
    addSecret(secret);
    for (let inside = 1; inside < secret.length; inside += 7) {
      for (const masked of [0, 300]) for (const t of saidAt(cutAt(limit, secret, inside, masked), limit)) clean(t, limit);
    }
    // What comes before it is still said.
    expect(thrownText(cutAt(TEXT_LIMIT, secret, 400, 0))).toBe(`${'x'.repeat(TEXT_LIMIT + MARGIN - 401)} ${TRUNCATED}`);
  });

  it('a held secret as it appears in an address, cut at any place', () => {
    const spaced = `${held('ENC', 60)} with/slash and more of it`;
    addSecret(spaced);
    const inAddress = encodeURIComponent(spaced);
    expect(inAddress).not.toBe(spaced);
    for (const limit of [TEXT_LIMIT, STACK_LIMIT]) {
      for (let inside = 1; inside <= inAddress.length; inside++) for (const t of saidAt(cutAt(limit, inAddress, inside), limit)) clean(t, limit);
    }
  });

  it('a held secret in its address form that is longer than what is looked at past the limit', () => {
    const spaced = `${held('ENCLONG', 150)} ${held('PART', 150)}/${held('END', 150)}`;
    addSecret(spaced);
    const inAddress = encodeURIComponent(spaced);
    expect(inAddress.length).toBeGreaterThan(MARGIN + 100);
    for (const limit of [TEXT_LIMIT, STACK_LIMIT]) {
      for (let inside = 1; inside <= inAddress.length; inside += 5) {
        for (const masked of [0, 300]) for (const t of saidAt(cutAt(limit, inAddress, inside, masked), limit)) clean(t, limit);
      }
    }
  });

  it('a held secret that ends as it starts, whole at the end of what is looked at: masked, not taken for a cut one', () => {
    const secret = `HELD-BORDER-${'k9'.repeat(280)}-HELD-BORDER`;
    addSecret(secret);
    for (const limit of [TEXT_LIMIT, STACK_LIMIT]) {
      for (const masked of [0, 300]) {
        for (const t of saidAt(cutAt(limit, secret, secret.length, masked), limit)) {
          clean(t, limit);
          expect(t).toContain(REDACTED);
        }
      }
    }
  });

  it('a secret that is known by its shape only, cut before its shape is complete', () => {
    const telegram = '123456789:made_up_telegram_token_for_this_test';
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwcm9iZSJ9.c2lnbmF0dXJlc2lnbmF0dXJl';
    const bearer = 'Bearer abcdefghijklmnop';
    for (const limit of [TEXT_LIMIT, STACK_LIMIT]) {
      for (const [secret, part] of [
        [telegram, 'made_up'],
        [jwt, 'eyJhbGci'],
        [bearer, 'abcd'],
      ]) {
        for (let inside = 1; inside <= secret.length; inside++) {
          for (const t of saidAt(cutAt(limit, secret, inside), limit)) {
            expect([inside, t.includes(part)]).toEqual([inside, false]);
            expect(t.endsWith(TRUNCATED)).toBe(true);
          }
        }
      }
    }
  });

  it('a text in a thrown object, of which 200 characters are said: the same', () => {
    const secret = held('FIELD', 250);
    addSecret(secret);
    for (let inside = 1; inside < secret.length; inside += 3) {
      const first = `token=${'T'.repeat(150)} `;
      const note = `${first}${'x'.repeat(200 + MARGIN - inside - first.length)}${secret} ${'z'.repeat(500)}`;
      const t = thrownText({ note }, 'log');
      expect([inside, /H/.test(t)]).toEqual([inside, false]);
      expect(t).toMatch(/^a thrown object: \{"note":"token=\[redacted\] x*… \[truncated\]"\}$/);
    }
  });

  it('what is said of a text that was cut off: not the last part that was looked at, unless it was masked', () => {
    // Nothing masked: the first part, up to the limit, as before.
    expect(thrownText('A'.repeat(5000))).toBe(`${'A'.repeat(TEXT_LIMIT - TRUNCATED.length)}${TRUNCATED}`);
    // A text that is looked at whole is said as before: this one is exactly as long as what is looked at.
    expect(thrownText(`token=${'T'.repeat(700)} ${'b'.repeat(TEXT_LIMIT + MARGIN - 707)}`)).toBe(`token=[redacted] ${'b'.repeat(TEXT_LIMIT + MARGIN - 707)}`);
    // A value that is masked up to where looking stopped: said as masked, and as cut off.
    expect(thrownText(`key=${'L'.repeat(5000)}`)).toBe(`key=[redacted]${TRUNCATED}`);
    // What comes after a masked value moves up. Of that, the last 256 characters that were looked at are not said.
    expect(thrownText(`token=${'T'.repeat(300)} ${'b'.repeat(5000)}`)).toBe(`token=[redacted] ${'b'.repeat(TEXT_LIMIT + MARGIN - 307 - MARGIN)}${TRUNCATED}`);
    expect(thrownText(`${'a'.repeat(300)} token=${'T'.repeat(700)} ${'b'.repeat(5000)}`)).toBe(`${'a'.repeat(300)} token=[redacted]${TRUNCATED}`);
    // The same for a stack in the log.
    const e = new Error('short');
    e.stack = `Error: short\n    at f (x.js:1:2) key=${'L'.repeat(20_000)}`;
    expect(thrownText(e, 'log')).toBe(`Error: short\n    at f (x.js:1:2) key=[redacted]${TRUNCATED}`);
  });

  it('withoutCutSecret: the start of a held secret at the end of a text is left out, a whole one is not', () => {
    const secret = held('UNIT', 40);
    addSecret(secret);
    for (let n = 1; n < secret.length; n++) expect(withoutCutSecret(`before. ${secret.slice(0, n)}`)).toBe('before. ');
    expect(withoutCutSecret(`before. ${secret}`)).toBe(`before. ${secret}`);
    expect(withoutCutSecret(`before. ${secret} after.`)).toBe(`before. ${secret} after.`);
    expect(withoutCutSecret(`${secret.slice(0, 10)} in the middle.`)).toBe(`${secret.slice(0, 10)} in the middle.`);
    expect(withoutCutSecret('nothing held in this.')).toBe('nothing held in this.');
    expect(withoutCutSecret('')).toBe('');
    // One held secret inside another: the longer one counts, whether the cut is in, before or after the inner one.
    const inner = held('INNER', 30);
    const outer = `HELD-OUTER-${inner}-and-the-end-of-the-outer-one`;
    addSecret(inner);
    addSecret(outer);
    for (let n = 1; n < outer.length; n++) expect([n, withoutCutSecret(`before. ${outer.slice(0, n)}`)]).toEqual([n, 'before. ']);
    expect(withoutCutSecret(`before. ${outer}`)).toBe(`before. ${outer}`);
    expect(withoutCutSecret(`before. ${inner}`)).toBe(`before. ${inner}`);
  });

  it('a very long text with many starts of a held secret in it: still quick', () => {
    const secret = `HELD-QUICK-${'a'.repeat(4000)}`;
    addSecret(secret);
    const e = new Error('short');
    e.stack = `${'HELD-QUICK-a'.repeat(1000)}${'a'.repeat(20_000)}`;
    const t0 = performance.now();
    const t = thrownText(e, 'log');
    expect(performance.now() - t0).toBeLessThan(500);
    expect(t.length).toBeLessThanOrEqual(STACK_LIMIT);
  });
});

describe('F-02: a value on a line after its name', () => {
  /** Made up for these tests. */
  const V = 'MY_SECRET_VALUE';
  const said = (text: string) => [redactText(text), thrownText(new Error(text)), thrownText(new Error(text), 'log'), thrownText(text)];
  const NAMES = ['auth', 'session', 'webhook', 'pin', 'key', 'otp', 'jwt', 'sig', 'pwd', 'pass', 'token', 'secret', 'password', 'cookie', 'signature', 'credentials'];
  const FORMS: [string, (name: string) => string][] = [
    ['name: and the value on the next line, indented', (n) => `${n}:\n  ${V}`],
    ['name = and the value on the next line', (n) => `${n} =\n${V}`],
    ['name= and the value on the next line', (n) => `${n}=\n${V}`],
    ['spaces after the colon and a Windows line end', (n) => `${n}:  \r\n\t${V}`],
    ['an old Mac line end', (n) => `${n}=\r${V}`],
    ['an empty line in between', (n) => `${n}:\n\n    ${V}`],
    ['JSON over two lines', (n) => `{"${n}":\n    "${V}"}`],
    ['a value with spaces on the next line', (n) => `${n}:\n  ${V} AND MORE`],
    ['a value with spaces on the next line, after =', (n) => `${n} =\n  ${V} AND MORE`],
    ['in a text of more lines', (n) => `Error: start failed\n${n}:\n    ${V}\n    at connect (file.js:10:5)`],
  ];
  for (const [form, write] of FORMS) {
    it.each(NAMES)(`%s, written as ${form}`, (name) => {
      for (const t of said(write(name))) {
        expect(t).not.toContain(V);
        expect(t).not.toContain('AND MORE');
        expect(t).toContain('[redacted]');
      }
    });
  }

  it('the first line with something on it is masked whole, and only that one', () => {
    expect(redactText('token:\n  abc def\nnext line')).toBe('token:\n  [redacted]\nnext line');
    expect(redactText('password =\nhunter2 and more  \nnext line')).toBe('password =\n[redacted]  \nnext line');
    expect(redactText('token:\n\n\n  abc def\nnext line')).toBe('token:\n\n\n  [redacted]\nnext line');
    // An empty value with a secret right under it: nothing of that one is left either.
    expect(redactText('token=\npassword: one two three')).toBe('token=\n[redacted]');
    // A line of a stack right under a name is masked too. The lines after it stay.
    expect(redactText('Error: no key:\n    at f (x.js:1:2)\n    at g (y.js:3:4)')).toBe('Error: no key:\n    [redacted]\n    at g (y.js:3:4)');
    // A value on the same line: the next line is left alone, as before.
    expect(redactText('token: abc\nplain words')).toBe('token: [redacted]\nplain words');
    // Nothing after the name at all.
    expect(redactText('token:\n  \n')).toBe('token:\n  \n');
    expect(redactText('token=')).toBe('token=');
  });

  it('a masked value that ends with a name of its own: that name is looked at too', () => {
    // After = a value stops at a space, so the next name is taken for the value: its own value is still masked.
    expect(redactText('pin= password: one two three')).toBe('pin= [redacted] [redacted]');
    expect(redactText('password: abc token="xyz" and more')).toBe('password: [redacted]"[redacted]" and more');
    // A line that is masked whole, or to its end, and ends with a name: the value under that name is masked as well.
    expect(redactText('session: abc key:\n   def ghi\nnext line')).toBe('session: [redacted]\n   [redacted]\nnext line');
    expect(redactText('token:\n  abc key:\n  def ghi\nnext line')).toBe('token:\n  [redacted]\n  [redacted]\nnext line');
    expect(redactText('token:\n  abc "key" :  \n\n  def ghi\nnext line')).toBe('token:\n  [redacted]  \n\n  [redacted]\nnext line');
    expect(redactText('auth=x%3Fkey%3D\n  def ghi\nnext line')).toBe('auth=[redacted]\n  [redacted]\nnext line');
    // Many of them in a row.
    expect(redactText(`token:${'\n key:'.repeat(50)}\n the-last-value\nnext line`)).toBe(`token:${'\n [redacted]'.repeat(51)}\nnext line`);
    // The name it ends with holds no secret: what is under it stays.
    expect(redactText('token: abc author:\n  Jane Doe')).toBe('token: [redacted]\n  Jane Doe');
    // Each of these names in each place.
    for (const first of NAMES) {
      for (const second of NAMES) {
        for (const text of [`${first}= ${second}: ${V} AND MORE`, `${first}: x ${second}:\n  ${V} AND MORE`, `${first}:\n  x ${second} =\n${V} AND MORE`, `${first}=x ${second}="${V} AND MORE"`]) {
          for (const t of said(text)) {
            expect([text, t.includes(V) || t.includes('AND MORE')]).toEqual([text, false]);
          }
        }
      }
    }
  });

  it.each(['author:\n  Jane Doe', 'signal =\nSIGTERM', 'keyboard:\r\n  us', 'Error: something failed\n    at f (x.js:1:2)\n    at g (y.js:3:4)', 'monkey=\nbanana'])('left as it is: %j', (text) => {
    expect(redactText(text)).toBe(text);
    expect(thrownText(new Error(text))).toBe(text);
  });

  it('many names with nothing after them, and a name with very many empty lines after it: still quick', () => {
    const t0 = performance.now();
    expect(redactText('key=\n'.repeat(2000))).not.toContain('key=\nkey');
    expect(redactText(`token:${'\n'.repeat(100_000)}`)).toBe(`token:${'\n'.repeat(100_000)}`);
    expect(redactText(`token:\n${' \t'.repeat(50_000)}`)).toBe(`token:\n${' \t'.repeat(50_000)}`);
    // A long value that is masked to the end of its line, and many of them.
    expect(redactText(`password: ${'word '.repeat(20_000)}key:\n  under it`)).toBe('password: [redacted]\n  [redacted]');
    expect(redactText('password: one two three key:\n'.repeat(3000))).not.toContain('one');
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe('G-01: any blank space between a name, its separator and its value', () => {
  /** Made up for these tests. */
  const V = 'MY_SECRET_VALUE';
  const said = (text: string) => [redactText(text), thrownText(new Error(text)), thrownText(new Error(text), 'log'), thrownText(text)];
  const NAMES = ['auth', 'session', 'webhook', 'pin', 'key', 'otp', 'jwt', 'sig', 'pwd', 'pass', 'token', 'secret', 'password', 'cookie', 'signature', 'credentials'];
  /** White space that is no space, no tab and no line end. */
  const BLANKS: [string, string][] = [
    ['a non-breaking space', '\u00a0'],
    ['a vertical tab', '\v'],
    ['a form feed', '\f'],
    ['an ideographic space', '\u3000'],
    ['a thin space', '\u2009'],
    ['a narrow non-breaking space', '\u202f'],
    ['a space, a non-breaking space and a tab', ' \u00a0\t'],
  ];
  const FORMS: [string, (name: string, blank: string) => string][] = [
    ['after =', (n, b) => `${n}=${b}${V}`],
    ['after :', (n, b) => `${n}:${b}${V} AND MORE`],
    ['before =', (n, b) => `${n}${b}=${V}`],
    ['before and after :', (n, b) => `${n}${b}:${b}${V} AND MORE`],
    ['in JSON, before and after the colon', (n, b) => `{"${n}"${b}:${b}"${V} AND MORE"}`],
    ['after =, before a quoted value', (n, b) => `${n}=${b}"${V} AND MORE"`],
    ['in a line of text', (n, b) => `the request failed, ${n}${b}=${b}${V}, try again`],
  ];
  for (const [blank, b] of BLANKS) {
    for (const [form, write] of FORMS) {
      it.each(NAMES)(`%s, ${blank} ${form}`, (name) => {
        for (const t of said(write(name, b))) {
          expect(t).not.toContain(V);
          expect(t).not.toContain('AND MORE');
          expect(t).toContain('[redacted]');
        }
      });
    }
  }

  /** The ends of a line that are no \n and no \r. */
  const ENDS: [string, string][] = [
    ['a line separator (U+2028)', '\u2028'],
    ['a paragraph separator (U+2029)', '\u2029'],
  ];
  for (const [end, e] of ENDS) {
    it.each(NAMES)(`%s, ${end} between the separator and the value`, (name) => {
      for (const text of [`${name}=${e}${V}`, `${name}:${e}  ${V} AND MORE`, `{"${name}":${e}"${V} AND MORE"}`, `${name} =${e}${e}\t${V} AND MORE`]) {
        for (const t of said(text)) expect([text, t.includes(V) || t.includes('AND MORE')]).toEqual([text, false]);
      }
    });
  }

  it.each(NAMES)('%s, a line end between the name and its separator', (name) => {
    for (const text of [`${name}\n= ${V}`, `${name}\n: ${V} AND MORE`, `"${name}"\r\n  : "${V} AND MORE"`, `${name}\n\n=\n${V} AND MORE`, `${name}\u2028:\u00a0${V} AND MORE`]) {
      for (const t of said(text)) expect([text, t.includes(V) || t.includes('AND MORE')]).toEqual([text, false]);
    }
  });

  it('what is around the value stays as it was', () => {
    expect(redactText('token=\u00a0abc def')).toBe('token=\u00a0[redacted] def');
    expect(redactText('token\u00a0: abc def, more')).toBe('token\u00a0: [redacted], more');
    expect(redactText('{"token"\u00a0:\u00a0"abc def"}')).toBe('{"token"\u00a0:\u00a0"[redacted]"}');
    expect(redactText('token\n= abc def')).toBe('token\n= [redacted] def');
    expect(redactText('token=\u2028abc def\nnext line')).toBe('token=\u2028[redacted]\nnext line');
    // A line that ends with a secret name, and the next one starts with a separator: taken for a value.
    expect(redactText('Refreshing the token\n==========\nnext line')).toBe('Refreshing the token\n=[redacted]\nnext line');
  });

  it.each(['author:\u00a0Jane Doe', 'signal\u00a0=\u00a0SIGTERM', 'monkey\n= banana', 'keyboard\u2028: us', 'Refreshing the page\n==========', 'spinning\u00a0: yes', 'Error: something failed\u00a0\n    at f (x.js:1:2)'])('left as it is: %j', (text) => {
    expect(redactText(text)).toBe(text);
    expect(thrownText(new Error(text))).toBe(text);
  });

  it('many names, each with much blank space and no separator after it: still quick', () => {
    const t0 = performance.now();
    const text = `key${' \u00a0\n'.repeat(300)}`.repeat(100);
    expect(redactText(text)).toBe(text);
    expect(redactText(`token\u00a0=${'\u00a0'.repeat(100_000)}`)).toBe(`token\u00a0=${'\u00a0'.repeat(100_000)}`);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe('G-02: what was masked before is not said now', () => {
  /** Made up for these tests. */
  const V = 'MY_SECRET_VALUE';
  const said = (text: string) => [redactText(text), thrownText(new Error(text)), thrownText(new Error(text), 'log'), thrownText(text)];
  const NAMES = ['auth', 'session', 'webhook', 'pin', 'key', 'otp', 'jwt', 'sig', 'pwd', 'pass', 'token', 'secret', 'password', 'cookie', 'signature', 'credentials'];

  it('a value with a carriage return in it, on the line under a name: masked to the end of its line', () => {
    expect(redactText('token:\n  "password": "abc\rdef"')).toBe('token:\n  [redacted]');
    expect(redactText('token:\n  password: abc\rdef\nnext line')).toBe('token:\n  [redacted]\nnext line');
    // Without the name above it: as before.
    expect(redactText('  "password": "abc\rdef"')).toBe('  "password": "[redacted]"');
    // A text with carriage returns only: all of it up to the end of the line.
    expect(redactText('key=\rabc\rdef\nnext line')).toBe('key=\r[redacted]\nnext line');
    // A text with Windows line ends: only the one line, and its line end stays.
    expect(redactText('token:\r\n  abc def\r\nnext line')).toBe('token:\r\n  [redacted]\r\nnext line');
    for (const name of NAMES) {
      for (const text of [`${name}:\n  "password": "abc\r${V} AND MORE"`, `${name} =\n  token: abc\r${V} AND MORE\nnext`, `${name}:\r  abc\r${V} AND MORE`]) {
        for (const t of said(text)) expect([text, t.includes(V) || t.includes('AND MORE')]).toEqual([text, false]);
      }
    }
  });

  it('a value that is itself a name, with its separator after it: the value of that name is masked too', () => {
    expect(redactText('pin= key= "token":"abc"')).toBe('pin= [redacted] "[redacted]":"[redacted]"');
    expect(redactText('pin= "token":"abc"')).toBe('pin= "[redacted]":"[redacted]"');
    expect(redactText("auth= otp= 'pin': 'abc def'")).toBe("auth= [redacted] '[redacted]': '[redacted]'");
    expect(redactText('session: abc key= token":"def"')).toBe('session: [redacted]":"[redacted]"');
    expect(redactText('api_key = abc%3Ftoken%3A "session":"def"')).toBe('api_key = [redacted] "[redacted]":"[redacted]"');
    expect(redactText('password: x api_key\\":\\"abc\\"')).toBe('password: [redacted]\\":\\"[redacted]\\"');
    expect(redactText('pin=token :abc')).toBe('pin=[redacted] :[redacted]');
    expect(redactText('pin= token\n= abc def')).toBe('pin= [redacted]\n= [redacted] def');
    // A quoted value with a separator after it that is no secret name: masked as before, and what follows it stays.
    expect(redactText('password="hunter2": login failed')).toBe('password="[redacted]": login failed');
    expect(redactText('pin= "author":"Jane"')).toBe('pin= "[redacted]":"Jane"');
    for (const first of NAMES) {
      for (const second of NAMES) {
        for (const text of [
          `${first}= "${second}":"${V} AND MORE"`,
          `${first}= ${first}= '${second}': '${V} AND MORE'`,
          `${first}: x ${second}\\":\\"${V} AND MORE\\"`,
          `${first}=${second} : ${V}`,
          `${first}=x%3F${second}%3D "${second}" = "${V} AND MORE"`,
          `${first}:\n  x "${second}"\n  : "${V} AND MORE"`,
        ]) {
          for (const t of said(text)) expect([text, t.includes(V) || t.includes('AND MORE')]).toEqual([text, false]);
        }
      }
    }
  });

  it('a name at the end of a masked value, however it is written', () => {
    // In escaped quotes, in capitals, and with blank space of any kind before its separator.
    expect(redactText('token:\n  x \\"api_key\\":\n  \\"abc\\"')).toBe('token:\n  [redacted]\n  [redacted]');
    expect(redactText('token:\n  x API_KEY =\n  abc def')).toBe('token:\n  [redacted]\n  [redacted]');
    expect(redactText('token:\n  x Api-Key\u00a0:\n  abc def')).toBe('token:\n  [redacted]\n  [redacted]');
    for (const second of NAMES) {
      for (const text of [`token:\n  x \\"${second}\\":\n  \\"${V} AND MORE\\"`, `token:\n  x ${second.toUpperCase()} =\n  ${V} AND MORE`, `session: x ${second}\u00a0=\n\n  ${V} AND MORE`]) {
        for (const t of said(text)) expect([text, t.includes(V) || t.includes('AND MORE')]).toEqual([text, false]);
      }
    }
  });
});

describe('every secret name in a text is looked at where it stands', () => {
  /** Made up for these tests. */
  const V = 'MY_SECRET_VALUE';

  it('a name inside a value that is already masked: its own value is masked too, also where it runs on after it', () => {
    // After = a value is one word; the name in that word has a value of its own that runs to the end of its part.
    expect(redactText('pin=session:abc def ghi, and more')).toBe('pin=[redacted], and more');
    // A quoted name inside a quoted value, with other quotes.
    expect(redactText('token":"clientSecret\':\' x-authname":"abc def')).toBe('token":"[redacted]"');
    expect(redactText('password="a \'pin\': \'b c" d e\' f')).toBe('password="[redacted]" f');
    // A name inside a masked value whose own value ends inside it changes nothing.
    expect(redactText('password: one key: two, three')).toBe('password: [redacted], three');
    expect(redactText('auth="x session: y" z')).toBe('auth="[redacted]" z');
    expect(redactText('x-auth: "a" key="b c" d')).toBe('x-auth: "[redacted]" key="[redacted]" d');
    // A name that holds no secret, inside a masked value: what follows that value stays.
    expect(redactText('pin=author:Jane Doe')).toBe('pin=[redacted] Doe');
  });

  it('twenty thousand made-up texts, each a few names with their values in every promised form: no value is ever said', () => {
    let seed = 20261205;
    const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    const pick = <T>(a: T[]): T => a[Math.floor(rnd() * a.length)];
    const SECRET = ['auth', 'session', 'webhook', 'pin', 'key', 'otp', 'jwt', 'sig', 'pwd', 'pass', 'token', 'secret', 'password', 'cookie', 'signature', 'credentials', 'access_token', 'x-api-key', 'clientSecret', 'API_KEY'];
    const PLAIN = ['author', 'user', 'code', 'at', 'url', 'signal', 'name'];
    const BLANK = ['', '', '', ' ', '\t', '\u00a0'];
    const BEFORE = ['', '', '', '', ' ', '\u00a0', '\n', '\n  '];
    const SEP = ['=', ':', '=', ':', '%3D', '%3A'];
    const wrap = (n: string) => pick([n, n, n, `"${n}"`, `'${n}'`, `\\"${n}\\"`]);
    let failed = 0;
    let first = '';
    for (let i = 0; i < 20_000; i++) {
      let serial = 0;
      // Every secret value is Z, a number and Z: nothing else in a text looks like that.
      const secret = () => `Z${serial++}Z`;
      let text = pick(['', 'Error: start failed\n', 'request failed: ']);
      for (let n = 1 + Math.floor(rnd() * 5); n > 0; n--) {
        if (rnd() < 0.2) {
          text += `${wrap(pick(PLAIN))}${pick(BEFORE)}${pick(SEP)}${pick(BLANK)}${pick(['Jane', 'x1', '"some words"', ''])}${pick([' ', '\n', ', '])}`;
          continue;
        }
        const name = `${wrap(pick(SECRET))}${pick(BEFORE)}`;
        const sep = pick(SEP);
        const blank = pick(BLANK);
        // A value with spaces and no quotes only after a colon, and then it ends its part.
        const kind = pick(sep === ':' || sep === '%3A' ? ['word', 'quoted', 'phrase', 'later', 'empty'] : ['word', 'quoted', 'later', 'empty']);
        if (kind === 'word') text += `${name}${sep}${blank}${secret()}${pick([' ', ' ', '\n', '\n  ', ', ', '; ', '\r\n', '\t', ' \u00a0'])}`;
        if (kind === 'quoted') {
          const quote = pick(['"', "'", '\\"']);
          text += `${name}${sep}${blank}${quote}${secret()} ${secret()}${quote}${pick([' ', '\n', ', ', '; ', '\r\n'])}`;
        }
        if (kind === 'phrase') text += `${name}${sep}${blank}${secret()} ${secret()} ${secret()}${pick(['\n', ', ', '; ', '\r\n'])}`;
        if (kind === 'later') text += `${name}${sep}${pick(['', ' '])}${pick(['\n', '\r\n', '\n\n', '\n  ', '\u2028', '\r'])}${secret()} ${secret()}${pick(['\n', '\r\n'])}`;
        // No value: the next name, on this line or the next, is then taken for it.
        if (kind === 'empty') text += `${name}${sep}${blank}${pick([' ', ' ', '\n', ', '])}`;
      }
      if (/Z\d+Z/.test(redactText(text)) || /Z\d+Z/.test(thrownText(text))) {
        failed++;
        first ||= text;
      }
    }
    expect([failed, first]).toEqual([0, '']);
  }, 30_000);

  it('very many names inside one masked value, of every kind: still quick, and no value is said', () => {
    const big = (s: string, n: number) => s.repeat(Math.ceil(n / s.length)).slice(0, n - (n % s.length));
    const t0 = performance.now();
    for (const text of [
      big('key: ZZ9 ', 200_000),
      `pin=${big('key=ZZ9', 200_000)}`,
      `pin=${big('key:ZZ9', 200_000)}`,
      `password="${big('key: ZZ9 ', 200_000)}"`,
      big('key="ZZ9 ', 200_000),
      big(`key='ZZ9 key="ZZ9 `, 200_000),
      big('key=\\"ZZ9 ', 200_000),
      big('key=bearer ZZ9 ', 200_000),
      `${big('key: ZZ9 ', 100_000)}${' '.repeat(100_000)},`,
      big('token:\n key:\n ZZ9\n', 200_000),
      big('key\n\n\n: ZZ9\n', 200_000),
    ]) {
      expect(redactText(text)).not.toContain('ZZ9');
    }
    expect(performance.now() - t0).toBeLessThan(1500);
    // A million characters of names in one value, after : and after =. Reading on from each name to the end of its value would take many seconds.
    const t1 = performance.now();
    expect(redactText(big('key: ZZ9 ', 1_000_000))).toBe('key: [redacted] ');
    expect(redactText(`pin=${big('key=ZZ9', 1_000_000)}`)).toBe('pin=[redacted]');
    expect(redactText(`${big('key: ZZ9 ', 500_000)}${' '.repeat(500_000)},`)).toBe(`key: [redacted] ${' '.repeat(500_000)},`);
    expect(performance.now() - t1).toBeLessThan(2500);
    // After = a value is one word: what comes after that word is no part of it.
    expect(redactText(`pin=key=${V} and more`)).toBe('pin=[redacted] and more');
  });
});

describe('H-02: a Bearer or Basic credential is masked, also when its word ends a value that is masked', () => {
  /** Made up for these tests: a credential as the Bearer and Basic pattern takes it (8 or more of a-z, 0-9 and ._~+/=-). */
  const T = 'MY_TOKEN-abcdefgh';
  const NB = '\u00a0';
  /** What is said of a text: masked, and in each description of an error with it. */
  const said = (text: string) => [redactText(text), thrownText(new Error(text)), thrownText(new Error(text), 'log'), thrownText(text), thrownText(text, 'log'), thrownText({ note: text, list: [text] }, 'log')];

  it.each([
    ['auth: try Bearer, the token on the next line', `auth: try Bearer\n${T}`],
    ['key : use Basic, the credential on the next line', `key : use Basic\n${T}`],
    ['a non-breaking space before the colon', `key${NB}: use Basic\n${T}`],
    ['a non-breaking space after the colon', `auth:${NB}try Bearer\n${T}`],
    ['pin=session:try Bearer, the token on the next line', `pin=session:try Bearer\n${T}`],
    ['the word after =', `pin=Bearer\n${T}`],
    ['Authorization: Bearer TOKEN', `Authorization: Bearer ${T}`],
    ['Authorization: Basic TOKEN', `Authorization: Basic ${T}`],
    ['Authorization: Bearer, the token on the next line', `Authorization: Bearer\n${T}`],
    ['in double quotes', `"auth": "try Bearer\n${T}"`],
    ['in single quotes', `'auth': 'use Basic\n${T}'`],
    ['in escaped quotes', `\\"auth\\":\\"try Bearer\n${T}\\"`],
    ['in double quotes that are not closed, blank space after the word', `"token":"abc Bearer  \n${T}`],
    ['the value on a later line ends with the word', `token:\n  use Bearer\n${T}`],
    ['nested names', `token: session: key: use Bearer\n${T}`],
    ['a name inside a value after =', `api_key=x%3Fauth%3Dtry Bearer\n${T}`],
    ['in the middle of a value that is masked anyway', `password: my Bearer ${T} and more`],
    ['in the middle of a quoted value', `"token": "abc Bearer ${T} def"`],
    ['blank space after the word', `auth: try Bearer   \n${T}`],
    ['a Windows line end', `auth: try Bearer\r\n${T}`],
    ['a carriage return', `auth: try Bearer\r${T}`],
    ['a line separator (U+2028)', `auth: try Bearer\u2028${T}`],
    ['a non-breaking space and a line end', `auth: try Bearer${NB}\n${T}`],
    ['in lower case', `auth: try bearer\n${T}`],
    ['in capitals', `AUTH: TRY BASIC\n${T}`],
    ['a stack: the message line ends with the word', `Error: request failed, auth: try Bearer\n${T}\n    at connect (file.js:10:5)`],
  ])('%s: the credential is said nowhere', (_, text) => {
    for (const t of said(text)) expect([text, t.includes(T)]).toEqual([text, false]);
  });

  it('what is said: the value and the credential, each masked; the usual forms as before', () => {
    expect(redactText(`auth: try Bearer\n${T}\nnext line`)).toBe('auth: [redacted] [redacted]\nnext line');
    expect(redactText(`key : use Basic\n${T}`)).toBe('key : [redacted] [redacted]');
    expect(redactText(`pin=session:try Bearer\n${T}`)).toBe('pin=[redacted] [redacted]');
    // As before.
    expect(redactText(`Authorization: Bearer ${T}`)).toBe('Authorization: [redacted]');
    expect(redactText(`Authorization: Bearer\n${T}`)).toBe('Authorization: [redacted]');
    expect(redactText(`Authorization: Basic ${T}, more`)).toBe('Authorization: [redacted], more');
    expect(redactText(`token=Bearer ${T}&x=1`)).toBe('token=[redacted]&x=1');
    expect(redactText(`"token":"Bearer ${T}"`)).toBe('"token":"[redacted]"');
    expect(redactText(`request failed: Bearer ${T} was refused`)).toBe('request failed: Bearer [redacted] was refused');
    expect(redactText(`Bearer\t${T}`)).toBe('Bearer [redacted]');
    // A word after it that is too short for a credential: as before.
    expect(redactText('Basic auth is off')).toBe('Basic auth is off');
    expect(redactText('auth: use Bearer\nnext')).toBe('auth: [redacted]\nnext');
  });

  it('after a colon, a credential is a value as any other: what follows it in its part is masked too', () => {
    expect(redactText(`clientSecret: Bearer ${T} and the rest, more`)).toBe('clientSecret: [redacted], more');
    expect(redactText(`clientSecret:${NB}Bearer ${T} and the rest\nnext`)).toBe(`clientSecret:${NB}[redacted]\nnext`);
    expect(redactText(`Authorization: Basic ${T} more words`)).toBe('Authorization: [redacted]');
    // Over a line end the credential is masked, and what follows it on its line stays as before.
    expect(redactText(`Authorization: Bearer\n${T} more words`)).toBe('Authorization: [redacted] more words');
    // After = a value is one word, also a credential.
    expect(redactText(`token=Bearer ${T} more words`)).toBe('token=[redacted] more words');
  });

  it('a credential that ends with the word of the next one: both are masked', () => {
    expect(redactText(`Basic ${T}/bearer ${T}2`)).toBe('Basic [redacted] [redacted]');
    expect(redactText(`x: Basic ${T}/bearer ${T}2`)).toBe('x: Basic [redacted] [redacted]');
    for (const t of said(`"password":"BASIC\n\n${T}/bearer ${T}9 x`)) expect(t).not.toContain('MY_TOKEN');
  });

  /** How far past its limit a text is looked at (MARGIN in bot/thrown.ts). */
  const MARGIN = 256;
  const saidAt = (text: string, limit: number): string[] => {
    if (limit === TEXT_LIMIT) return [thrownText(text), thrownText(text, 'log'), thrownText(new Error(text))];
    const e = new Error('short');
    e.stack = text;
    return [thrownText(e, 'log')];
  };

  it.each([TEXT_LIMIT, STACK_LIMIT])('a long text, cut at any place around the word and its credential: nothing of the credential is said (%i are said)', (limit) => {
    for (const shape of [`auth: try Bearer\n${T}`, `pin=session:try Bearer\n${T}`, `key${NB}: use Basic\n${T}`, `Authorization: Bearer\n${T}`]) {
      for (let at = limit - 60; at <= limit + MARGIN + 20; at++) {
        const text = `${'x'.repeat(at)} ${shape} ${'z'.repeat(2000)}`;
        for (const t of saidAt(text, limit)) {
          expect([at, t.includes('MY_T')]).toEqual([at, false]);
          expect(t.length).toBeLessThanOrEqual(limit);
        }
      }
    }
  }, 60_000);

  it('twenty thousand made-up texts in which a value ends with Bearer or Basic and the credential follows it: no credential is ever said', () => {
    let seed = 20261205;
    const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    const pick = <T>(a: T[]): T => a[Math.floor(rnd() * a.length)];
    const SECRET = ['auth', 'session', 'webhook', 'pin', 'key', 'otp', 'jwt', 'sig', 'pwd', 'pass', 'token', 'secret', 'password', 'cookie', 'signature', 'credentials', 'access_token', 'x-api-key', 'clientSecret', 'API_KEY', 'Authorization'];
    const BLANK = ['', '', '', ' ', '\t', NB];
    const BEFORE = ['', '', '', '', ' ', NB, '\n', '\n  '];
    const SEP = ['=', ':', '=', ':', '%3D', '%3A'];
    const WORD = ['Bearer', 'Basic', 'bearer', 'BASIC'];
    /** What stands between the word and its credential. */
    const BETWEEN = [' ', ' ', '\n', '\r\n', '\n  ', '   \n', `${NB}\n`, '\t', '\r', '\u2028', '\n\n'];
    const wrap = (n: string) => pick([n, n, n, `"${n}"`, `'${n}'`, `\\"${n}\\"`]);
    let failed = 0;
    let first = '';
    for (let i = 0; i < 20_000; i++) {
      let serial = 0;
      // Every credential is Z, a number, Z and eight letters: nothing else in a text looks like that.
      const credential = () => `Z${serial++}Zabcdefgh`;
      let text = pick(['', 'Error: start failed\n', 'request failed: ']);
      for (let n = 1 + Math.floor(rnd() * 4); n > 0; n--) {
        const name = `${wrap(pick(SECRET))}${pick(BEFORE)}${pick(SEP)}${pick(BLANK)}`;
        const word = pick(WORD);
        const end = pick([' ', '\n', ', ', '; ', '\r\n']);
        const kind = pick(['plain', 'quoted', 'later', 'inside', 'alone', 'chain']);
        if (kind === 'plain') text += `${name}${pick(['try ', 'use ', ''])}${word}${pick(BETWEEN)}${credential()}${end}`;
        if (kind === 'quoted') {
          const quote = pick(['"', "'", '\\"']);
          text += `${name}${quote}abc ${word}${pick(BETWEEN)}${credential()}${quote}${end}`;
        }
        if (kind === 'later') text += `${name}\n  use ${word}${pick(BETWEEN)}${credential()}\n`;
        if (kind === 'inside') text += `${name}x ${word} ${credential()} y${end}`;
        if (kind === 'alone') text += `${word}${pick(BETWEEN)}${credential()}${end}`;
        if (kind === 'chain') text += `${name}${wrap(pick(SECRET))}${pick(SEP)}try ${word}${pick(BETWEEN)}${credential()}${end}`;
      }
      if (/Z\d+Z/.test(redactText(text)) || /Z\d+Z/.test(thrownText(text))) {
        failed++;
        first ||= text;
      }
    }
    expect([failed, first]).toEqual([0, '']);
  }, 60_000);
});

describe('H-06: a text whose lines do not end with \\n is read once', () => {
  const LS = '\u2028';
  const PS = '\u2029';
  /** At most n characters: unit again and again, whole units only. */
  const big = (unit: string, n: number) => unit.repeat(Math.floor(n / unit.length));
  /** The fastest of five runs, in ms: what else the machine does counts least. A run that is far too slow ends the measuring. */
  const time = (f: () => void): number => {
    let best = Infinity;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      f();
      best = Math.min(best, performance.now() - t0);
      if (best > 2000) break;
    }
    return best;
  };
  /** Many names in one text, none of whose lines ends with \n (and two that do, as before). */
  const FAMILIES: [string, (n: number) => string][] = [
    ['carriage returns only', (n) => big('token=\rabc ', n)],
    ['line separators (U+2028) only', (n) => big(`token=${LS}abc `, n)],
    ['paragraph separators (U+2029) only', (n) => big(`token=${PS}abc `, n)],
    ['the three mixed, after = and after :', (n) => big(`token=\rabc key:${LS}def pin=${PS}ghi `, n)],
    ['a name without a value on each line', (n) => big('\rtoken=\r7_', n)],
    ['quoted names, with %3d', (n) => big('token\\"%3d\r\t%3d', n)],
    ['much blank space at the end of the one long line', (n) => `${big('token=\rabc ', n / 2)}${' '.repeat(n / 2)}`],
    ['line feeds', (n) => big('token=\nabc ', n)],
    ['Windows line ends', (n) => big('token=\r\nabc ', n)],
  ];

  it.each(FAMILIES)('%s: eight times as long takes about eight times as long, not sixty-four times', (_, make) => {
    const small = make(64_000);
    const large = make(512_000);
    redactText(small); // once before measuring
    const a = time(() => redactText(small));
    const b = time(() => redactText(large));
    // In step with the length this is about 8, and quadratic about 64; a slow or busy machine changes both alike.
    expect([a, b, b / Math.max(a, 1) < 24]).toEqual([a, b, true]);
    expect(b).toBeLessThan(1500);
  }, 120_000);

  it('the same is masked as before: a value on a later line up to the next \\n, and the blank space at its end stays', () => {
    expect(redactText('token=\rabc token=\rdef')).toBe('token=\r[redacted]');
    expect(redactText(`token=${LS}abc token=${LS}def`)).toBe(`token=${LS}[redacted]`);
    expect(redactText(`token=${PS}abc def\nnext line`)).toBe(`token=${PS}[redacted]\nnext line`);
    expect(redactText('\rtoken=\r7_\rtoken=\r7_')).toBe('\rtoken=\r[redacted]');
    expect(redactText('token\\"%3d\r\t%3d')).toBe('token\\"%3d\r\t[redacted]');
    expect(redactText(`token=\rabc key:${LS}def pin=${PS}ghi \nnext`)).toBe('token=\r[redacted] \nnext');
    expect(redactText('token=\rabc   \t ')).toBe('token=\r[redacted]   \t ');
    expect(redactText(`password:\r  one two   ${LS}  \nnext`)).toBe(`password:[redacted]   ${LS}  \nnext`);
    expect(redactText('token:\r\r\r  value here  \r\nnext')).toBe('token:[redacted]  \r\nnext');
    expect(redactText('token=\r\nabc def\r\nnext')).toBe('token=\r\n[redacted]\r\nnext');
    // Many names, and the text cut where the bot cuts it: no value is said.
    for (const [, make] of FAMILIES) {
      const text = make(50_000);
      expect(redactText(text)).not.toMatch(/abc|def|ghi|7_|%3d$/);
      expect(thrownText(text, 'log')).not.toMatch(/abc|def|ghi|7_/);
    }
  });
});
