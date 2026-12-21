import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/core/command';

function expectError(input: string) {
  const cmd = parseCommand(input);
  expect(cmd.kind).toBe('error');
  if (cmd.kind !== 'error') return;
  expect(typeof cmd.message).toBe('string');
  expect(cmd.message.trim().length).toBeGreaterThan(0);
}

describe('pip units in command numbers', () => {
  describe('rejects pip suffixes outside distance fields', () => {
    it.each([
      // acceptance-criteria examples
      'buy eurusd 1pip sl 10',
      'sell eurusd 0.2pips sl 20',
      'buy eurusd 1pLots sl 10',
      'short eurusd 1p% sl 15',
      'buy limit eurusd 0.1 @1.08p sl 20',
      'alert eurusd > 1.08p',
      'risk 1pip',
      'reset 1000p confirm',
      // lot sizes
      'buy eurusd 1p',
      'buy eurusd 1pl',
      'buy eurusd 1plot',
      'buy eurusd 0.5pipslots',
      'BUY EURUSD 1PIP SL 10',
      'Buy EurUsd 1Pips',
      // risk-sized orders
      'buy eurusd 1pip%',
      'sell eurusd 2PIPS%',
      // pending prices, including the at alias
      'buy limit eurusd 0.1 @ 1.08pip sl 20',
      'buy limit eurusd 0.1 at 1.08p sl 20',
      'sell stop eurusd 0.1 AT 1.08PIPS',
      'buy limit eurusd @1.08P',
      // alerts
      'alert eurusd above 1.08pip',
      'alert eurusd < 1.08PIPS',
      'ALERT EURUSD 1.08P',
      // risk with and without a percent sign
      'risk 1p',
      'risk 1pips',
      'risk 1p%',
      'risk 1.5pip%',
      'RISK 2PIP',
      // formatted reset balances
      'reset 1000pip',
      'reset $1000p confirm',
      'reset 25,000pips confirm',
      'reset $25,000.50P yes',
      'RESET 5000PIP CONFIRM',
    ])('%j', (input) => {
      expectError(input);
    });
  });

  describe('keeps rejecting bad distances', () => {
    it.each([
      'buy eurusd sl',
      'buy eurusd tp',
      'buy eurusd trail',
      'buy eurusd ts',
      'buy eurusd trailing',
      'buy eurusd sl 0',
      'buy eurusd tp 0pips',
      'buy eurusd trail 0p',
      'buy eurusd sl abc',
      'buy eurusd sl 10x',
      'buy eurusd sl 10pp',
      'buy eurusd sl 10pipspips',
      'buy eurusd tp 1.2.3',
      'buy eurusd sl -5',
      'buy eurusd sl p',
      'buy eurusd sl pips',
      'buy eurusd sl 10%',
      'buy eurusd sl 10lots',
    ])('%j', (input) => {
      expectError(input);
    });
  });

  describe('accepts plain and pip-suffixed distances', () => {
    it.each([
      ['buy eurusd sl 20', { slPips: 20 }],
      ['buy eurusd sl 20p', { slPips: 20 }],
      ['buy eurusd sl 20pip', { slPips: 20 }],
      ['buy eurusd sl 20pips', { slPips: 20 }],
      ['buy eurusd SL 20PIPS', { slPips: 20 }],
      ['buy eurusd sl 12.5Pip', { slPips: 12.5 }],
      ['buy eurusd sl .5p', { slPips: 0.5 }],
      ['buy eurusd tp 40', { tpPips: 40 }],
      ['buy eurusd tp 40p', { tpPips: 40 }],
      ['buy eurusd tp 40pip', { tpPips: 40 }],
      ['buy eurusd tp 40pips', { tpPips: 40 }],
      ['buy eurusd TP 7.25PiPs', { tpPips: 7.25 }],
      ['buy eurusd trail 15', { trailPips: 15 }],
      ['buy eurusd trail 15p', { trailPips: 15 }],
      ['buy eurusd trail 15pip', { trailPips: 15 }],
      ['buy eurusd trail 15pips', { trailPips: 15 }],
      ['buy eurusd ts 15', { trailPips: 15 }],
      ['buy eurusd ts 15P', { trailPips: 15 }],
      ['buy eurusd TS 2.5pips', { trailPips: 2.5 }],
      ['buy eurusd trailing 8', { trailPips: 8 }],
      ['buy eurusd trailing 8pip', { trailPips: 8 }],
      ['buy eurusd Trailing 0.75PIP', { trailPips: 0.75 }],
      ['buy eurusd 0.5 sl 20pips tp 40p trail 15pip', { lots: 0.5, slPips: 20, tpPips: 40, trailPips: 15 }],
      ['sell eurusd 1% sl 30P tp 60PIPS ts 10Pip', { riskPct: 1, slPips: 30, tpPips: 60, trailPips: 10 }],
    ] as const)('%j', (input, expected) => {
      const cmd = parseCommand(input);
      expect(cmd.kind).toBe('order');
      if (cmd.kind !== 'order') return;
      expect(cmd).toMatchObject({ symbol: 'EURUSD', ...expected });
    });
  });

  describe('keeps parsing other numeric values', () => {
    it.each([
      ['buy eurusd 0.5', { kind: 'order', side: 'buy', type: 'market', symbol: 'EURUSD', lots: 0.5 }],
      ['buy eurusd 2', { kind: 'order', side: 'buy', type: 'market', symbol: 'EURUSD', lots: 2 }],
      ['buy eurusd .25', { kind: 'order', side: 'buy', type: 'market', symbol: 'EURUSD', lots: 0.25 }],
      ['buy eurusd 1l', { kind: 'order', side: 'buy', type: 'market', symbol: 'EURUSD', lots: 1 }],
      ['sell eurusd 0.3lot', { kind: 'order', side: 'sell', type: 'market', symbol: 'EURUSD', lots: 0.3 }],
      ['sell eurusd 1.5lots', { kind: 'order', side: 'sell', type: 'market', symbol: 'EURUSD', lots: 1.5 }],
      ['BUY EURUSD 2LOTS', { kind: 'order', side: 'buy', type: 'market', symbol: 'EURUSD', lots: 2 }],
      ['sell gbpjpy 1% sl 30', { kind: 'order', side: 'sell', type: 'market', symbol: 'GBPJPY', riskPct: 1, slPips: 30 }],
      ['buy eurusd 0.5% sl 20', { kind: 'order', side: 'buy', type: 'market', symbol: 'EURUSD', riskPct: 0.5, slPips: 20 }],
      [
        'buy limit eurusd 0.2 @1.0800 sl 15',
        { kind: 'order', side: 'buy', type: 'limit', symbol: 'EURUSD', lots: 0.2, price: 1.08, slPips: 15 },
      ],
      [
        'sell stop eurusd 0.1 at 1.0750',
        { kind: 'order', side: 'sell', type: 'stop', symbol: 'EURUSD', lots: 0.1, price: 1.075 },
      ],
      ['buy-limit eurusd @ 1.0850', { kind: 'order', side: 'buy', type: 'limit', symbol: 'EURUSD', price: 1.085 }],
      ['alert eurusd > 1.0850', { kind: 'alert', symbol: 'EURUSD', cond: 'above', price: 1.085 }],
      ['alert eurusd below 1.07', { kind: 'alert', symbol: 'EURUSD', cond: 'below', price: 1.07 }],
      ['alert 1.1', { kind: 'alert', symbol: undefined, cond: undefined, price: 1.1 }],
      ['risk 1.5', { kind: 'risk', pct: 1.5 }],
      ['risk 2%', { kind: 'risk', pct: 2 }],
      ['risk 100', { kind: 'risk', pct: 100 }],
      ['reset confirm', { kind: 'reset', confirmed: true, balance: undefined }],
      ['reset 25000 confirm', { kind: 'reset', confirmed: true, balance: 25000 }],
      ['reset $25,000 yes', { kind: 'reset', confirmed: true, balance: 25000 }],
      ['reset 1,000.50', { kind: 'reset', confirmed: false, balance: 1000.5 }],
    ] as const)('%j', (input, expected) => {
      expect(parseCommand(input)).toEqual(expected);
    });
  });

  describe('keeps existing bounds', () => {
    it.each(['risk 0', 'risk 101', 'risk 101%', 'buy eurusd 0', 'buy eurusd 101%', 'reset 99 confirm', 'reset 100000001'])(
      '%j',
      (input) => {
        expectError(input);
      },
    );
  });
});
