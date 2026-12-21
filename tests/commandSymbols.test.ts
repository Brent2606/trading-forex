import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/core/command';

function expectError(input: string) {
  const cmd = parseCommand(input);
  expect(cmd.kind).toBe('error');
  if (cmd.kind !== 'error') return;
  expect(typeof cmd.message).toBe('string');
  expect(cmd.message.trim().length).toBeGreaterThan(0);
}

// Malformed pair tokens: embedded digits, leading/trailing punctuation, repeated or
// mixed separators, misplaced separators and unsupported separators.
const MALFORMED = [
  'EU1RUSD',
  'EURUSD1',
  '1EURUSD',
  '#EURUSD',
  'EURUSD!',
  '/EURUSD',
  'EURUSD-',
  'EUR//USD',
  'EUR--USD',
  'EUR-_USD',
  'EUR/-USD',
  'EU/RUSD',
  'EURU/SD',
  'EUR.USD',
  'EUR:USD',
  'EUR\\USD',
  'EURUSDX',
  'EURUS',
] as const;

describe('currency pair tokens in terminal commands', () => {
  describe('rejects the reported examples', () => {
    it.each(['buy eurusd0.01 sl 20', 'sell gbp/jpy0.5% sl 30', 'close EURUSD#1004', 'x EURUSD1004'])('%j', (input) => {
      expectError(input);
    });
  });

  describe('rejects malformed pairs in orders', () => {
    it.each(MALFORMED.flatMap((p) => [`buy ${p} 0.01 sl 20`, `sell ${p} 1% sl 30`, `buy limit ${p} @1.08 sl 20`, `long ${p}`]))(
      '%j',
      (input) => {
        expectError(input);
      },
    );
  });

  describe('rejects malformed close targets', () => {
    it.each(MALFORMED.flatMap((p) => [`close ${p}`, `x ${p}`]))('%j', (input) => {
      expectError(input);
    });
  });

  describe('rejects malformed pairs in alerts with otherwise valid prices', () => {
    it.each(MALFORMED.flatMap((p) => [`alert ${p} > 1.0850`, `alert ${p} below 1.05`, `alert ${p}<1.05`]))('%j', (input) => {
      expectError(input);
    });
  });

  describe('rejects malformed pairs in explicit chart commands', () => {
    it.each(MALFORMED.flatMap((p) => [`chart ${p}`, `tf ${p} h4`, `c h1 ${p}`]))('%j', (input) => {
      expectError(input);
    });
  });

  describe('rejects malformed bare chart shortcuts, also with a valid timeframe', () => {
    it.each(MALFORMED.flatMap((p) => [p, `${p} h4`, `m15 ${p}`, `eurusd ${p}`]))('%j', (input) => {
      expectError(input);
    });
  });

  describe('rejects syntactically valid but unknown pairs', () => {
    it.each([
      'buy usdeur 0.01 sl 20',
      'sell USD/EUR 1% sl 30',
      'buy limit usd_eur @1.08 sl 20',
      'close usdeur',
      'x USD-EUR',
      'alert usdeur > 1.08',
      'chart usdeur h4',
      'usdeur',
      'usd/eur h4',
      'abcxyz',
    ])('%j', (input) => {
      expectError(input);
    });
  });

  describe('resolves mixed-case known pairs in all four forms to canonical symbols', () => {
    const FORMS = ['EurUsd', 'eUR/usD', 'Eur-Usd', 'EUR_usd'] as const;
    it.each(FORMS.flatMap((p) => [
      [`buy ${p}`, { kind: 'order', side: 'buy', type: 'market', symbol: 'EURUSD' }],
      [`close ${p}`, { kind: 'close', target: { symbol: 'EURUSD' } }],
      [`x ${p}`, { kind: 'close', target: { symbol: 'EURUSD' } }],
      [`alert ${p} > 1.085`, { kind: 'alert', symbol: 'EURUSD', cond: 'above', price: 1.085 }],
      [`chart ${p}`, { kind: 'chart', symbol: 'EURUSD', tf: undefined }],
      [p, { kind: 'chart', symbol: 'EURUSD', tf: undefined }],
    ] as const))('%j', (input, expected) => {
      expect(parseCommand(input)).toEqual(expected);
    });
  });

  describe('keeps parsed fields of valid commands', () => {
    it.each([
      ['buy eurusd 0.01 sl 20', { kind: 'order', side: 'buy', type: 'market', symbol: 'EURUSD', lots: 0.01, slPips: 20 }],
      ['sell gbp/jpy 0.5% sl 30', { kind: 'order', side: 'sell', type: 'market', symbol: 'GBPJPY', riskPct: 0.5, slPips: 30 }],
      ['buy limit EUR_USD@1.08 sl 20', { kind: 'order', side: 'buy', type: 'limit', symbol: 'EURUSD', price: 1.08, slPips: 20 }],
      ['sell-stop usd-jpy 0.2 @ 151.5 tp 40', { kind: 'order', side: 'sell', type: 'stop', symbol: 'USDJPY', lots: 0.2, price: 151.5, tpPips: 40 }],
      ['short AUD/NZD 1% sl 25 trail 15', { kind: 'order', side: 'sell', type: 'market', symbol: 'AUDNZD', riskPct: 1, slPips: 25, trailPips: 15 }],
      ['close 1004', { kind: 'close', target: { id: 1004 } }],
      ['close #1004', { kind: 'close', target: { id: 1004 } }],
      ['x 1004', { kind: 'close', target: { id: 1004 } }],
      ['x #1004', { kind: 'close', target: { id: 1004 } }],
      ['close gbp/usd', { kind: 'close', target: { symbol: 'GBPUSD' } }],
      ['alert eurusd > 1.0850', { kind: 'alert', symbol: 'EURUSD', cond: 'above', price: 1.085 }],
      ['alert gbpjpy<190.5', { kind: 'alert', symbol: 'GBPJPY', cond: 'below', price: 190.5 }],
      ['alert 1.09', { kind: 'alert', symbol: undefined, cond: undefined, price: 1.09 }],
      ['chart gbpusd h4', { kind: 'chart', symbol: 'GBPUSD', tf: 'H4' }],
      ['tf m15', { kind: 'chart', symbol: undefined, tf: 'M15' }],
      ['c EUR/JPY d1', { kind: 'chart', symbol: 'EURJPY', tf: 'D1' }],
      ['gbpjpy m15', { kind: 'chart', symbol: 'GBPJPY', tf: 'M15' }],
      ['H1 cad_jpy', { kind: 'chart', symbol: 'CADJPY', tf: 'H1' }],
      ['h4', { kind: 'chart', symbol: undefined, tf: 'H4' }],
      ['M5', { kind: 'chart', symbol: undefined, tf: 'M5' }],
    ] as const)('%j', (input, expected) => {
      expect(parseCommand(input)).toEqual(expected);
    });
  });
});
