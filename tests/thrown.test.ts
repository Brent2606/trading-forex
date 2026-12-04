import { describe, expect, it } from 'vitest';
import { thrownText } from '../bot/thrown';

/**
 * What the crash handler says about what was thrown. Whatever it is, the answer is a text, and
 * describing it never throws: the crash handler has to go on (see bot/main.ts).
 */
describe('thrownText: what was thrown, as text', () => {
  it('an Error: its stack for the log, its message for the owner', () => {
    const e = new Error('a crash made by the test');
    expect(thrownText(e, true)).toBe(e.stack);
    expect(thrownText(e, true)).toMatch(/^Error: a crash made by the test\n {4}at /);
    expect(thrownText(e)).toBe('a crash made by the test');
    expect(thrownText(new TypeError('x is not a function'))).toBe('x is not a function');
  });

  it('an Error without a stack, without a message, or whose stack or message is no text', () => {
    const noStack = new Error('no stack');
    noStack.stack = undefined;
    expect(thrownText(noStack, true)).toBe('no stack');
    expect(thrownText(new RangeError(''))).toBe('RangeError');
    const odd = new Error('message');
    Object.defineProperty(odd, 'stack', { value: 42 });
    expect(thrownText(odd, true)).toBe('message');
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
    ['a plain object', { code: 7, where: 'test' }, '{"code":7,"where":"test"}'],
    ['an object with a message', { message: 'it went wrong' }, 'it went wrong'],
    ['an object without a prototype', Object.create(null) as object, '{}'],
    ['an array', [1, 'two'], '[1,"two"]'],
  ])('%s', (_name, value, text) => {
    expect(thrownText(value)).toBe(text);
    expect(thrownText(value, true)).toBe(text);
  });

  it('an object that can not be turned into JSON: it says what kind of thing it is', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(thrownText(circular)).toBe('[object Object]');
    expect(thrownText({ n: 1n })).toBe('[object Object]');
  });

  it('something whose every property throws, even when asked what it is: still a text, and no error', () => {
    const hostile = new Proxy(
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
      },
    );
    expect(() => thrownText(hostile, true)).not.toThrow();
    expect(thrownText(hostile, true)).toBe('something that can not be described');
    const badStack = new Error('message');
    Object.defineProperty(badStack, 'stack', {
      get() {
        throw new Error('no stack');
      },
    });
    expect(thrownText(badStack, true)).toBe('[object Error]');
  });

  it('a large value is cut off at 1000 characters', () => {
    expect(thrownText('x'.repeat(5000))).toHaveLength(1000);
    expect(thrownText({ text: 'y'.repeat(5000) })).toHaveLength(1000);
    expect(thrownText('x'.repeat(5000)).endsWith('…')).toBe(true);
  });
});
