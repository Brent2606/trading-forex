import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/core/command';

function expectError(input: string) {
  const cmd = parseCommand(input);
  expect(cmd.kind).toBe('error');
  if (cmd.kind !== 'error') return;
  expect(typeof cmd.message).toBe('string');
  expect(cmd.message.trim().length).toBeGreaterThan(0);
}

describe('position and order command targets', () => {
  describe('rejects surplus arguments', () => {
    it.each([
      // acceptance-criteria examples
      'flatten EURUSD',
      'close all EURUSD',
      'x winners GBPUSD',
      'cancel all #1007',
      'be all #1004',
      'reverse #1004 #1005',
      // every command name
      'flatten all',
      'flatten 1004',
      'close 1004 1005',
      'close eurusd gbpusd',
      'close losers now',
      'x all all',
      'x #1004 eurusd',
      'be 1004 1005',
      'be #1004 all',
      'breakeven all 1004',
      'breakeven #1004 #1005',
      'cancel 1007 1008',
      'cancel all all',
      'rev 1004 1005',
      'rev 1004 eurusd',
      'reverse 1004 all',
      // case and whitespace do not hide surplus arguments
      '  FLATTEN   EURUSD  ',
      'CLOSE   ALL\tEURUSD',
      ' Rev  #1004   1005 ',
    ])('%j', (input) => {
      expectError(input);
    });
  });

  describe('rejects a missing target', () => {
    it.each(['close', 'x', 'be', 'breakeven', 'cancel', 'rev', 'reverse', '  CLOSE  ', ' Rev\t'])('%j', (input) => {
      expectError(input);
    });
  });

  describe('rejects invalid targets', () => {
    it.each(['close nonsense', 'x #', 'be winners', 'be eurusd', 'cancel losers', 'cancel #', 'rev all', 'reverse eurusd'])(
      '%j',
      (input) => {
        expectError(input);
      },
    );
  });

  describe('parses valid commands', () => {
    it.each([
      ['flatten', { kind: 'close', target: 'all' }],
      ['  FLATTEN  ', { kind: 'close', target: 'all' }],
      ['close all', { kind: 'close', target: 'all' }],
      ['x all', { kind: 'close', target: 'all' }],
      ['close winners', { kind: 'close', target: 'winners' }],
      ['close profit', { kind: 'close', target: 'winners' }],
      ['x profits', { kind: 'close', target: 'winners' }],
      ['close losers', { kind: 'close', target: 'losers' }],
      ['close loss', { kind: 'close', target: 'losers' }],
      ['x losses', { kind: 'close', target: 'losers' }],
      ['close 1004', { kind: 'close', target: { id: 1004 } }],
      ['close #1004', { kind: 'close', target: { id: 1004 } }],
      ['x #1004', { kind: 'close', target: { id: 1004 } }],
      ['close eurusd', { kind: 'close', target: { symbol: 'EURUSD' } }],
      ['close EUR/USD', { kind: 'close', target: { symbol: 'EURUSD' } }],
      ['x gbp/usd', { kind: 'close', target: { symbol: 'GBPUSD' } }],
      ['Close EurUsd', { kind: 'close', target: { symbol: 'EURUSD' } }],
      ['   close    all   ', { kind: 'close', target: 'all' }],
      ['\tCLOSE \t #1004 ', { kind: 'close', target: { id: 1004 } }],
      ['be all', { kind: 'breakeven', target: 'all' }],
      ['be 1004', { kind: 'breakeven', target: { id: 1004 } }],
      ['breakeven #1004', { kind: 'breakeven', target: { id: 1004 } }],
      ['  BE   ALL ', { kind: 'breakeven', target: 'all' }],
      ['cancel 1007', { kind: 'cancel', target: { id: 1007 } }],
      ['cancel #1007', { kind: 'cancel', target: { id: 1007 } }],
      ['cancel all', { kind: 'cancel', target: 'all' }],
      [' Cancel    ALL  ', { kind: 'cancel', target: 'all' }],
      ['rev 1004', { kind: 'reverse', id: 1004 }],
      ['rev #1004', { kind: 'reverse', id: 1004 }],
      ['reverse 1004', { kind: 'reverse', id: 1004 }],
      ['  REVERSE   #1004  ', { kind: 'reverse', id: 1004 }],
    ] as const)('%j', (input, expected) => {
      expect(parseCommand(input)).toEqual(expected);
    });
  });
});
