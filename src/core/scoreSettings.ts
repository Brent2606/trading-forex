/**
 * Every value, apart from the rule itself and the price data, that a score of the lab is made of.
 *
 * The lab scores with these values and no others, and all of them are part of the identity of a
 * score (see scoreIdentity). A new value that can change a score belongs in here: then it is in
 * the identity by itself, and a change of it makes the old scores void.
 *
 * What is fixed in the code of the calculation (signals, indicators, how orders fill, the lot
 * size, the trading sessions) is not a setting: that is what SCORE_RULES names.
 */
export interface ScoreSettings {
  // ---- costs and fills
  /** Commission in dollars per lot, per side. */
  commissionPerLot: number;
  /** Stop slippage in ATR(14) multiples. */
  stopSlipAtr: number;

  // ---- size and risk of a trade
  startBalance: number;
  /** Risk per trade in % of the balance. */
  riskPct: number;
  /** Size of a trade without a stop. No rule of the lab trades without one, so it changes nothing today. */
  fixedLots: number;
  leverage: number;
  allowLong: boolean;
  allowShort: boolean;

  // ---- which bars count, and as what
  /** A series with fewer bars is left out. */
  minBars: number;
  /** Share of the bars that is training data; the validation data starts here. */
  trainEnd: number;
  /** Share of the bars where the validation data ends and the holdout starts. */
  valEnd: number;

  // ---- fitness and score
  /** Rank on the cautious SQN, and only with enough validation trades (see cautiousSqn). */
  cautious: boolean;
  /** Fewer training trades than this lower the fitness, by missingTradePenalty each. */
  minTrades: number;
  missingTradePenalty: number;
  /** Fewer training trades than this: no score. */
  minTrainTrades: number;
  /** Fewer validation trades than this: not validated and, with `cautious`, no score. */
  minValTrades: number;
  /** The same without `cautious`, for the score only. */
  plainMinValTrades: number;
  /** Trades that count towards the sample-size factor of the plain SQN. */
  sqnTradesCap: number;
  /** The same for the cautious SQN. */
  rankTradesCap: number;
  /** Size, in R, of the loss that the cautious SQN adds to every sample. */
  assumedLossR: number;

  // ---- validated and robust (see gates)
  minProfitFactor: number;
  minHoldTrades: number;
  minSqn: number;
  /** A pair counts towards the breadth from this many trades outside the training data. */
  minPairTrades: number;
  /** The breadth only counts from this many pairs. */
  minPairs: number;
  /** Share of those pairs that has to be profitable. */
  minPairShare: number;
}

/** Settings that a lab gets with its configuration (LabConfig) or from LAB_STOP_SLIP_ATR. */
type Configured = 'commissionPerLot' | 'stopSlipAtr' | 'cautious' | 'minTrades';

/** The values of all other settings. */
export const STANDARD_SCORE: Readonly<Omit<ScoreSettings, Configured>> = Object.freeze({
  startBalance: 100_000,
  riskPct: 0.5,
  fixedLots: 0.1,
  leverage: 500,
  allowLong: true,
  allowShort: true,
  minBars: 300,
  trainEnd: 0.6,
  valEnd: 0.8,
  missingTradePenalty: 0.08,
  minTrainTrades: 20,
  /*
   * On 2.8 years of real hourly data, strategies picked with 40+ validation trades held up
   * clearly better on the unseen holdout than those picked with 20, and they trade more often.
   */
  minValTrades: 40,
  plainMinValTrades: 10,
  sqnTradesCap: 100,
  rankTradesCap: 400,
  assumedLossR: 1,
  minProfitFactor: 1.1,
  minHoldTrades: 20,
  minSqn: 1,
  minPairTrades: 3,
  minPairs: 3,
  minPairShare: 0.6,
});

/**
 * Name of the calculation itself: everything in the code that turns a rule, the data and the
 * settings into a score. Give it a new name when that code starts to give other scores, so
 * scores of two calculations never look alike. A test keeps a fingerprint of the results and
 * fails when they change under the same name (tests/scoreIdentity.test.ts).
 */
export const SCORE_RULES = 'neonfx-rules-1';

/** The names of all settings, always in the same order. */
export function settingNames(s: ScoreSettings): (keyof ScoreSettings)[] {
  return (Object.keys(s) as (keyof ScoreSettings)[]).sort();
}

export function sameSettings(a: ScoreSettings, b: ScoreSettings): boolean {
  const names = settingNames(a);
  // Object.is: a value that is not a number equals itself, so it can't look like a change every time.
  return names.length === settingNames(b).length && names.every((name) => Object.is(a[name], b[name]));
}
