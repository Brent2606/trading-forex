import { describe, expect, it } from 'vitest';
import { addSecret, isSecretName, REDACTED, redactText } from '../bot/redact';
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
