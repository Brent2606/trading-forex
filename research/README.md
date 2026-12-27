# Research: is there an edge to trade?

Scripts that test trading ideas on real price history, each on data the method never saw.
They run in their own container next to the bot (`run.sh`, one CPU), not inside it.

| Script | Question |
| --- | --- |
| `trend_daily.py` | Does following the 1 / 3 / 12-month trend across 16 pairs pay, over 20 years of daily closes? |
| `ml_hourly.py` | Can a model that learns price action from ~35 descriptions of the market trade hourly bars at a profit (walk-forward, costs included)? |
| `ml_signal.py` | Is anything predictable in hourly bars before costs, and how does it compare with what a trade costs? |
| `ml_daily.py` | The learning model on 20 years of daily closes: 2009-2026 all unseen. |
| `ml_lab.py` | One bench for the learning model on hourly, 4-hour and daily bars: trades its most confident 10 / 5 / 2 / 1% of situations, next to random entries, with a breakdown of where the result comes from. |
| `carry_daily.py` | Does holding high-interest currencies against low-interest ones pay, after the broker's mark-up on overnight financing? |
| `fx_styles.py` | Do value (purchasing power) and dollar carry improve on carry, alone or together? With the bar the combination had to clear. |
| `clock_effects.py` | Two effects that follow the clock: the night a broker books three days of interest at once, and moves that recur at the same hours of the day. |
| `patterns.py` | Seven chart patterns as fixed rules: false breakouts, bounces at levels, range breakouts, a trend pullback. |
| `holdout_power.ts` | How long does an independent test of the lab's choice have to take, how often would it be wrong, and what is the lab's own holdout worth on prices without any edge? The numbers behind `docs/holdout-voorstel.md`; it changes nothing. |
| `mt5/NeonfxExport.mq5` + `icm_import.py` | Export a broker's own history from MetaTrader 5 (bars, real spreads from ticks, swap rates) and check it before use. |

## Findings (26 November 2026, Yahoo Finance history, 16 pairs)

| Approach | Unseen data | Result |
| --- | --- | --- |
| The lab's rule-based strategies (hourly) | last 204 days | −0.10 to −0.13R per trade; holdout-tested picks +0.02R in one run, −0.11R in the next |
| Trend following, daily | 20 years | Sharpe −0.03 before costs, −0.29 after costs and financing; every lookback from 10 to 252 days negative |
| Learning model, daily | 18 years | IC +0.005 (1 day) and −0.013 (5 days): no predictive power; loses after costs like random picks |
| Learning model, hourly | 22 months, 656 trades | −0.02R (±0.04) per trade after costs, against −0.15R for random entries |
| Predictability of hourly bars | 4 folds | IC +0.01 to +0.04 at every horizon; top/bottom 10% earn +0.6 pips (1 h) to +3.4 pips (24 h) before a cost of 2.3 pips |

### Does a different risk:reward help? (hourly learning model, same walk-forward)

| Stop / target (ATR), max hold | Trades | Model | Random entries |
| --- | --- | --- | --- |
| 1.5 / 1.5 (1:1), 24 h | 493 | +0.02R (±0.04), 57% wins | −0.15R, 49% wins |
| 1.5 / 3 (1:2), 48 h | 592 | −0.04R (±0.06), 36% wins | −0.06R, 35% wins |
| 3 / 6 (1:2), 96 h | 1518 | −0.07R (±0.03), 36% wins | −0.08R, 35% wins |

The model's skill is in small, short moves: at 1:1 it wins clearly more often than chance, at
1:2 it is no better than random entries. (The 1:1 row is a rerun with entry thresholds set
relative to the base win rate; the first run gave −0.02R over 656 trades. Both are zero within
the margin.) Account size and risk per trade only scale the result: on a 10,000 account at 1%
risk these three rows come to about +970, −2,260 and −10,400.

**Reading it.** Nothing here makes money on unseen data. The hourly learning model is the one
lead: it beats random entries by about 0.13R and roughly earns back its costs. That evidence
is thin: 2.8 years of free quote data, overlapping samples at the 24-hour horizon (the only one
where the edge exceeds costs on paper), and a 1-hour signal small enough to be noise in the
quotes. The decisive test is the same scripts on the broker's own history with its real
spreads.

## Broker data (27 November 2026, IC Markets EU demo, MetaTrader 5)

The export gives 16 years of hourly bars (from October 2010) for 12 of the 16 pairs, 2 years
for USDCAD, AUDJPY, CADJPY and AUDNZD, and real daily bars from 1996-2004 on. Spreads are
measured from two weeks of ticks, per hour of the broker's clock: EUR/USD about 0.06 pips by
day and 5 pips in the hour of the daily rollover; crosses 0.3-0.8 pips by day and 13-28 pips at
the rollover. With commission and slippage a EUR/USD trade costs about 1.1 pips, not the 1.6
assumed before. Trades are filled as at a broker: a buy opens at the ask and closes at the bid.

Seven tests were written down in `variants_icm.sh` before any of them ran. Unseen data: 12
years for hourly and 4-hour bars (a new model every year, trained on the 4 years before), 25
years for daily bars.

| Test (most confident 1% unless noted) | Trades | Model | Random entries |
| --- | --- | --- | --- |
| Daily bars 1:1, swing | 2878 (top 10%) | −0.01R (±0.02) | −0.01R |
| Daily bars 1:2, swing | 2196 (top 10%) | −0.02R (±0.03) | −0.06R |
| Trend following on daily closes, 30 years | | Sharpe +0.15 before costs, −0.07 after costs and financing; single lookbacks −0.43 to +0.05 | |
| 4-hour bars 1:1, long-term picture | 668 | −0.05R (±0.04) | −0.07R |
| 4-hour bars 1:2, long-term picture | 552 | +0.03R (±0.06) | +0.01R |
| Hourly 1:2 | 2230 | +0.03R (±0.03) | −0.10R |
| Hourly 1:1, as first run | 3394 | **+0.11R (±0.02)**: an artefact, see below | −0.13R |
| Hourly 1:1, no entries around the rollover | 2349 | +0.02R (±0.02) | −0.07R |
| Hourly 1:1, no entries around the rollover and flat before it | 2322 | **0.00R (±0.02)** | −0.09R |
| The same with doubled spreads and 0.5 pip extra cost | 2419 | −0.05R (±0.02) | −0.08R |

**Reading it.** Still nothing that makes money. The hourly model is real in one sense: in every
version it beats random entries by 0.04-0.09R, on 12 years it never saw. That is worth about
what a trade costs, so it ends at zero, and below zero when costs are a little higher than
measured. Swing trading on daily bars, the 4-hour scale, the long-term picture and 1:2 added
nothing. On the earlier Yahoo data the hourly 1:1 model's top 1% made +0.07R over 578 trades;
the broker data, with six times the history, does not confirm it.

## Carry (27 November 2026)

A different source of return from predicting prices: hold the currencies with the highest
central-bank rate against those with the lowest and collect the difference every night. Ranked
once a month on the rate at the end of the month before; rates from the Bank for International
Settlements. The broker's cut is read from its own swap rates: what a buyer pays and a seller
receives differ by 2.2% a year, so 1.1% a year per unit of money held in a pair.

| Top 2 against bottom 2, each side as large as the account | IC Markets closes, 7 currencies, 30 years | Yahoo closes, 8 currencies, 24 years |
| --- | --- | --- |
| Before costs | +4.2%/yr at 11% vol, Sharpe 0.37 | +3.8%/yr, Sharpe 0.33 |
| After the mark-up, held as crosses (cheapest) | +3.1%/yr, Sharpe 0.27 (t = 1.5) | +2.8%/yr, Sharpe 0.24 (t = 1.2) |
| After the mark-up, each currency against the dollar | +2.3%/yr, Sharpe 0.20 (t = 1.1) | +2.1%/yr, Sharpe 0.18 (t = 0.9) |
| Worst drop (2008) | −45% | −45% |
| Last five years, after the mark-up | +1.5%/yr | +1.5%/yr |

Top 3 against bottom 3 and highest against lowest give the same picture, a little weaker. With
40 random rankings in place of the interest rates the same code makes −0.3%/yr on average
(never more than +2.3%), so the result comes from the rates and not from the machinery.

**Reading it.** This is the first thing in this folder that is positive after costs on two
data sets, and it is no discovery: nearly all of it is the interest itself (3.7% a year
collected on average), and the exchange rate has not taken it back. But it is small, it is
not statistically firm after the mark-up, and it is paid for with rare, deep losses when
markets panic. After the broker's cut it earns about what a savings account pays, with a
−45% year in the history. For the euro the rate series is the main refinancing rate, which
overstates euro interest by about half a point in 2014-2022.

### Can a crash filter make carry safer?

Three well-known ways of stepping aside, written down (and committed) before they were run,
each using only what was known the day before and looked at once a week. Figures are after
trading costs and the broker's mark-up, for the main basket.

| | IC Markets closes | Yahoo closes |
| --- | --- | --- |
| No filter | +3.1%/yr, Sharpe 0.27, worst drop −45%, 2008: −32% | +2.8%/yr, Sharpe 0.24, worst drop −45%, 2008: −32% |
| 1. Smaller when the basket gets rough (size = typical / current 21-day volatility, at most 1) | +2.5%/yr, Sharpe 0.31, worst drop −26%, 2008: −18% | +2.3%/yr, Sharpe 0.29, worst drop −22%, 2008: −14% |
| 2. Out when currencies are restless (top quarter of 21-day FX volatility so far) | +2.1%/yr, Sharpe 0.26, worst drop −36%, 2008: −19% | +1.8%/yr, Sharpe 0.22, worst drop −30%, 2008: −16% |
| 3. Out after three losing months | +1.9%/yr, Sharpe 0.24, worst drop −34%, 2008: −8% | +1.8%/yr, Sharpe 0.23, worst drop −27%, 2008: −5% |

Against the unfiltered basket held at the filter's own average size all the time, no filter
adds return (−0.0 to −0.6%/yr, every |t| below 0.5). What filter 1 does add is a smoother
ride: at 87-89% average size its worst drop is −22 to −26%, where a constant position of that
size would have dropped −40%. That holds for look-backs of 10 to 63 days (Sharpe 0.27-0.33,
worst drop −21 to −28%), so it does not hang on the 21 days chosen in advance.

**Reading it.** Shrinking the position when the basket turns rough about halves the worst
loss for half a point of return a year. It makes carry easier to live with, not more
profitable: still about +2.4% a year after the broker's cut.

### Can other documented styles improve it? (`fx_styles.py`)

Two more styles with published evidence, a candidate for the bot and the bar it had to clear,
all committed before the first run: **value** (buy the two currencies whose real value in
dollars fell most against their own level of five years ago, sell the two that rose most;
consumer prices from the BIS, used three months late), **dollar carry** (all other currencies
against the dollar, bought while their average rate is above the US rate) and the candidate:
the three in equal parts with the volatility filter. The bar: a Sharpe ratio of at least 0.5
after trading costs and the broker's mark-up, on both data sets.

| After all costs | IC Markets closes, 2003-2026 | Both data sets, 2009-2026 |
| --- | --- | --- |
| Carry | +3.2%/yr, Sharpe 0.28 | Sharpe 0.44-0.46 |
| Value | −1.3%/yr, Sharpe −0.14 | Sharpe 0.06-0.12 |
| Dollar carry | −0.3%/yr, Sharpe −0.03 | Sharpe 0.03-0.05 |
| Carry + value, half each | +1.5%/yr at 5.8% vol, Sharpe 0.26 | Sharpe 0.49-0.51 |
| All three, a third each | +1.0%/yr at 4.9% vol, Sharpe 0.21 | Sharpe 0.46-0.47 |
| **The candidate** (all three + filter) | +0.4%/yr at 3.0% vol, Sharpe 0.14, worst drop −12% | Yahoo: +2.0%/yr at 4.7% vol, Sharpe 0.42 |

**The bar is not reached** on either data set (0.14 and 0.42). Value and dollar carry earn
nothing here on their own; mixed with carry they lower the risk and the return alike, so the
Sharpe ratio stays where carry already was. The Yahoo run looks better only because its history
starts after the 2008 crash: over the same years (from 2009) the two sources agree to within
0.05 on every line. Carry on its own remains the one positive result, at about a savings
account's return. It is not built into the bot.

## Effects that follow the clock (`clock_effects.py`, 27 November 2026)

Both tests and their bar (Sharpe 0.5 and t 2 after all costs) were committed before the first
run; 16 years of the broker's hourly bars, fills at bid / ask at the spread of that hour.

**A. The triple-swap night.** A broker books interest on open positions once a day at the
rollover, and three days at once in the night from Wednesday to Thursday. The test: open an
hour before that rollover on the side that receives interest, close two hours after it.

| | Result |
| --- | --- |
| Price move in those three hours toward the receiving side, all pairs | Wednesday −1.6 pips (t = −10.3), other nights −0.1 pips |
| The same, measured in days of interest given back | Mon −0.8, Tue −0.6, Thu −0.9 and Wed **−4.7** days (each ±0.2 to 0.3) |
| The trade, all pairs where interest beats cost, 476 weeks | −2.5%/yr of the money in the trades, Sharpe −2.1 (t = −6.5), 0 of 13 years up |

The interest is no gift. A currency pair is quoted for delivery two working days later; at the
rollover that date moves on a day, three days on Wednesday, and the price moves by exactly that
much interest. The swap makes up for it, less the broker's cut. On Wednesday the price even
gives back more than three days, most of all in yen pairs.

Looked at afterwards, so no test: taking the other side (selling the receiving side and paying
the interest) makes nothing over all pairs (Sharpe 0.18). For yen pairs alone in 2022-2026 it
made +2.8 pips a trade (Sharpe 1.0, t = 2.0), but that subset was picked because it looked
best, the broker's real swap is about 0.8 pips dearer than modelled, and at today's interest
difference nothing is left. Not pursued.

**B. Time of day.** For each pair and year: the strongest run of rising hours and of falling
hours over the four years before, traded every day of the next year if larger than the cost.

| All pairs together, years the rule never saw | Result |
| --- | --- |
| Does one period's pattern come back the next year? | Correlation +0.16 |
| Before costs | +1.7%/yr of the money in the trades at 1.7% vol, Sharpe +0.98 (t = +3.6), 12 of 13 years up |
| After costs | −1.3%/yr, Sharpe −0.79, 2 of 13 years up |
| Per trade | +0.1 to +1.7 pips before costs, against a cost of 1.0 to 2.0 pips |

**Reading it.** The same picture as with the learning model: there are real, repeatable
effects in these markets, and they are worth about one pip a trade, which is what a trade
costs. Commission alone is 0.5 to 1.3 pips. Neither test reaches the bar.

## Chart patterns as fixed rules (`patterns.py`, 27 November 2026)

The project's owner named four patterns from his own trading. Each was written as a fixed rule
(seven in all), committed before the first run, and traded on every occurrence in 16 years:
130,000 trades, each risking 1R for a target of 2R, with real costs.

| Pattern | Trades | Before costs | After costs |
| --- | --- | --- | --- |
| 1. False breakout of yesterday's high / low | 16,124 | −0.02R | −0.13R |
| 2. False breakout of the night range | 25,108 | −0.01R | −0.12R |
| 3. Bounce at yesterday's high / low | 2,018 | −0.02R | −0.10R |
| 4. Bounce at a round number | 10,643 | −0.02R | −0.09R |
| 5. Breakout of the night range | 28,523 | **+0.02R** (t = +2.9) | −0.05R |
| 6. Breakout of yesterday's high / low | 25,290 | +0.00R | −0.06R |
| 7. Trend with a pullback to the 50-bar average | 22,233 | −0.03R | −0.17R |

None is positive after costs in any of the four periods. Taken on every occurrence, these
set-ups are a coin flip before costs; only the break of the night range carries on a little
more often than not. A trade costs 0.07 to 0.14R here, so a rule needs about +0.1R before costs
just to break even.

## Stacking the small effects (`stack_icm.sh`, 27 November 2026)

The learning model with the clock effects as extra input (each pair's own habit at each hour),
trading within one broker day: in, hold a fixed number of hours, out; no stop, no target, nothing
open around the rollover. The rule for choosing was committed first: the setting with the
highest per-day t-value on the unseen years up to 2021 is the one candidate, to be judged on the
years after.

| The candidate: hold 8 hours, most confident 1% | Trades | Per trade, after costs | Sharpe | Per-day t |
| --- | --- | --- | --- | --- |
| Unseen years up to 2021 (chosen here) | 766 | +0.11R, +3.6 pips | +0.72 | +1.85 |
| **Unseen years after 2021 (judged here)** | 848 | **+0.09R, +3.8 pips** | **+0.62** | **+1.39** |
| All unseen years, 2015-2026 | 1,614 | +0.10R (random entries: −0.05R) | | +2.26 |

**The bar (Sharpe 0.5 and t 2 on the years after 2021) is not reached**: the Sharpe ratio
passes, the t-value does not. And the candidate does not survive the checks that followed
(`stack2_icm.sh`, `stack3_icm.sh`; what a real edge should show was committed first).

| Most confident 1%, per trade after costs | Unseen years up to 2021 | Years after 2021 |
| --- | --- | --- |
| The candidate (8 hours, clock features, seed 7) | +0.11R | **+0.09R** |
| The same with another random seed (11) | +0.09R | +0.02R |
| The same with another random seed (23) | +0.02R | −0.06R |
| Holding 6 hours instead of 8 | −0.01R | −0.10R |
| Holding 10 hours instead of 8 | +0.03R | 0.00R |
| 8 hours, doubled spreads and 0.5 pip extra cost | −0.02R | +0.01R |
| 8 hours without the clock features | +0.07R | −0.03R |
| 4 hours, with clock features | +0.04R | −0.02R |

The seed only changes which rows and features each tree happens to see. A result that goes
from +0.09R to −0.06R with another seed, and to −0.10R with a holding time two hours shorter,
was luck in which trades happened to land in the top 1%. **The candidate is rejected.** What
does hold in every run: the model beats random entries by 0.05 to 0.15R, which is again about
what a trade costs. Before 2021 nearly every setting was slightly positive; after 2021 the
average is zero.

One thing learned about the bench itself: at the most confident 1% a single run carries a
noise of about ±0.06R from the seed alone. No setting should be believed on one seed.

## Does the model read direction, or only pick cheap moments? (`fx_matched.sh`, 27 November 2026)

Trying the scripts for other markets on made-up random walks showed something awkward: the
model "beat" random entries there by 0.04 to 0.08R, although a random walk has no direction to
read. It simply chose the market and hour where a trade is cheapest. So the two currency runs
behind the statement "the model beats random entries" were repeated unchanged (same seed, the
same trades) with two more yardsticks: all entries in the same pair, hour and side that year,
and the opposite trade entered on the very same bar. The opposite trade pays the same costs at
the same moment, so half the gap between the two is what choosing the side was worth.

| Most confident 10%, per trade | Stop and target, flat before the rollover (13 unseen years, 24,700 trades) | In for 8 hours, clock features (12 years, 14,313 trades) |
| --- | --- | --- |
| Result after costs | −0.018R | +0.007R |
| Random entries | −0.061R | −0.062R |
| All entries in the same pair, hour and side | −0.072R | −0.055R |
| The opposite trade on the same bars | −0.128R | −0.129R |
| **Choosing the side is worth** | **+0.055R** (per-day t = +7.4) | **+0.068R** (per-day t = +4.2) |
| A trade at the moments it picks costs | 0.073R | 0.061R |

The other buckets say the same: +0.052R, +0.051R and +0.070R for the most confident 5%, 2% and
1% of the first run (per-day t 5.1, 3.1, 3.1), against a cost of 0.07R each time.

**Reading it.** On currencies the worry does not hold: the model picks moments that are no
cheaper than average (it trades mostly in the quiet Asian hours, where a trade is relatively
dear), and what it earns over random entries is direction. This is the clearest figure so far
for what the model knows: choosing the side is worth about 0.055R a trade, measured far beyond
chance, and acting on it costs 0.073R. The gap is a quarter of the costs.

### The same trades at other costs, and year by year (`fx_books.sh`, `whatif_costs.py`, 28 November 2026)

The first run was repeated with three random seeds and every trade written down, so the same
trades could be priced again (the model learns "target before stop", so its trades do not
depend on commission or slippage). Most confident 10%, about 24,600 trades a seed, 7.8 a day:

| Per trade after costs, average of three seeds | All unseen years | Up to 2021 | After 2021 |
| --- | --- | --- | --- |
| As tested (7 dollars a lot, 0.3 pip slippage) | −0.020R (t = −3.0) | 0.000R | −0.048R |
| Slippage 0.1 pip | −0.011R | +0.010R | −0.038R |
| and commission 4.50 dollars a lot | +0.003R (t = +0.4) | +0.024R | −0.024R |
| and no commission at all | +0.027R (t = +4.0) | +0.047R | 0.000R |

The seeds agree (−0.018R, −0.018R, −0.025R as tested). Cheaper trading does not rescue it,
because the skill itself has faded:

| What choosing the side was worth | Per trade | Per-day t | What a trade cost |
| --- | --- | --- | --- |
| Unseen years up to 2021 | +0.072R | +7.8 | 0.072R |
| After 2021 | +0.026R | +2.6 | 0.074R |
| 2024 and later | +0.017R | +1.3 | 0.082R |

Year by year: +0.19R (2014), +0.09R, +0.13R, +0.07R, +0.07R, +0.05R, +0.07R (2020), +0.02R,
+0.04R, +0.03R, +0.01R (2024), −0.01R, +0.05R (2026). Buys and sells carry it alike (+0.057R
and +0.048R), also in the three hours after the rollover (+0.081R and +0.065R), so it is not
the bid-price trap, which would show in buys only. It sits mostly in the quiet hours: +0.07 to
+0.08R for entries at 02:00-04:00 on the broker's clock, +0.03R on average later in the day.
Restricting to the cheaper half of the pairs (chosen on cost alone) lifts the most confident
1% to +0.022R as tested (t = +0.9; −0.004R after 2021): nothing to build on.

**Reading it.** Up to 2021 the model read direction about as well as a trade costs. Since
then that has shrunk to a third, and since 2024 it cannot be told from zero. On currencies the
problem today is no longer only the costs.

## Other markets: gold, oil and stock indices (plan written down 27 November 2026, before the data existed)

**Why.** On currencies every real effect found so far is worth about what a trade costs: a
round trip costs roughly 12% of what the price moves in an hour. On gold and on the large
stock indices that share is expected to be a few percent, because they move far more per hour
against their spread. That is an expectation from general knowledge, to be measured first.

**Data.** `mt5/NeonfxExportMarkets.mq5` exports from the same IC Markets EU demo account:
hourly, daily and quarter-hour bars, the hours each market trades, swap rates, and the spread
per hour of the broker's clock measured from three weeks of ticks, three ways: per tick, per
second, and in the first minute of the hour. Fifteen markets, fixed here: XAUUSD, XAGUSD,
XTIUSD, XBRUSD, US500, USTEC, US30, US2000, DE40, UK100, F40, STOXX50, JP225, AUS200, HK50.
A market counts in a verdict only with at least six years of hourly bars.

**Costs, fixed here.**
- Bars are bid prices; fills as at a broker. An entry or exit at the open of an hourly bar pays
  the spread measured in the first minute of that hour; a stop or target inside a bar pays the
  hour's average over time. Today's spread in points is used for every year.
- No entry in an hour for which no spread could be measured, in broker hours 23, 0 and 1, or
  on the first bar after any break in the bars (a reopening). A stop that is jumped over is
  filled at the open of the bar, not at the stop.
- Commission as the broker publishes it for this account: 7 dollars per lot round trip on
  metals, none on indices. Its pages do not say for oil: charged as for metals, to be safe.
- Slippage: half the market's average spread per round trip.
- Stress test: spreads and slippage doubled.

**Step 1, a measurement, no bar:** what a round trip costs as a share of the hourly move, per
market and per hour of the day, today and over the years, next to the same figure for the
sixteen currency pairs.

**Step 2, the seven chart-pattern rules** of `patterns.py`, unchanged: same hours, 1R for 2R,
day trades flat at 22:00. Only the units are adapted: the round number is the 1, 2.5 or 5
times a power of ten closest to 1% of the price a year earlier. Pattern 7 may stay open up to
five days and is charged the broker's own swap for every night; a short is also charged an
estimated dividend yield, a long is not credited one (so both sides err against the trade).
Two more rules for indices with a home session, fixed here: (8) false breakout and (9)
breakout of the range built before the home session opens (from 02:00 until 10:00 for DE40,
UK100, F40 and STOXX50; until 17:00, which includes the first half hour of cash trading, for
US500, USTEC, US30 and US2000), taken in the first five hours after that.

**Step 3, the learning model** (`ml_lab.py` with `MARKETS=1`), a new model every year trained
on the four years before, as on currencies. Two settings, each run with three random seeds
(7, 11, 23) from the start:
- M1: day trade with stop and target, 1.5 ATR each, flat at 23:00;
- M2: no stop or target, in for four hours and out, within one broker day.
Both with the clock features and with a few numbers every day trader looks at: the move since
yesterday's close, since today's open and since the home session opened, where the price sits
in today's range, how far into the day it is. Instead of currency strength: the market's move
against the average of its group (indices, metals, oil).

Added before the data arrived, after trying the scripts on made-up random walks (reported next
to every result, not part of the bar): the average of all entries in the same market, hour and
side that year. On random walks the model "beat" random entries by 0.04 to 0.08R without
knowing anything about direction, simply by choosing the market and hour where a trade is
cheapest; against entries in the same market, hour and side nothing was left. The same
made-up data showed the pattern test to be fair: before costs every rule came out at zero,
once the made-up prices moved in steps fine enough that a stop is not jumped over.

**The bar, fixed here.** Seventeen cells are looked at (nine pattern rules; four confidence
buckets for each of the two model settings). With that many, a t-value of 2 turns up by luck
in one test round out of three, so:
1. after all costs a per-day t-value of at least 3 over all unseen years (for a model: on the
   average of the three seeds);
2. positive in both blocks of years, up to 2021 and after (patterns: in three of four periods);
3. models: every seed positive in both blocks;
4. not the market simply going up: sells must not lose, and a model must beat the same number
   of trades on the same sides entered at random times;
5. still not negative with doubled spreads and slippage.
A cell that clears all five is a candidate; it then has to hold with neighbouring settings
before anything is proposed for the bot. A t-value between 2 and 3 is a lead, not a result.

**What the export showed (28 November 2026, written down before any test was run on it).**
- All fifteen markets exist under these names. The broker's hourly history for them only starts
  in 2015 or 2016 (silver: April 2017); before that the "hourly" series holds one bar a day.
  The importer leaves those older bars out, by a fixed rule: the history starts at the first
  month after which every month has at least 200 bars. That leaves 10 to 12 years of hourly
  bars, so the model's unseen years run from early 2020 (two years up to 2021, five after) and
  the pattern rules have three of the four periods to be judged on: all three must be positive.
- AUS200 has under two years of history and is left out, as the six-year rule says.
- The ticks of DE40 did not arrive in time (a time-out in MetaTrader); its spread was measured
  again with `mt5/NeonfxSpreads.mq5`, the same way.
- Index swaps are steep: about 5.5% a year on top of the benchmark rate on either side (a long
  US500 position pays close to 10% a year). It only touches pattern 7, the one rule that holds
  overnight.
- One lot of oil is 100 barrels here, so "7 dollars a lot, to be safe" comes to 7 cents a
  barrel on a 2-cent spread. That is almost certainly more than the broker charges (its general
  help text says commission is for currencies and metals only). The rule stands for the
  verdict as written; the cost table shows oil both ways.

### Step 1, measured: what a round trip costs against the hourly move (`mkt_costs.log`)

Entry hours 03:00-20:00 on the broker's clock, the last twelve months, today's costs; the last
two columns hold today's costs against the hourly moves of earlier years.

| Market | Share of the hourly move | In its best hour | 2019-22 | 2023-26 |
| --- | --- | --- | --- | --- |
| Gold (XAUUSD) | 1.0% | 0.6% | 4.2% | 1.8% |
| Silver (XAGUSD) | 3.2% | 1.8% | 18.3% | 6.8% |
| US Tech 100 (USTEC) | 1.8% | 0.7% | 3.3% | 2.2% |
| Wall Street 30 (US30) | 1.7% | 0.5% | 1.9% | 1.8% |
| Germany 40 (DE40) | 1.6% | 0.9% | 3.4% | 2.9% |
| Japan 225 (JP225) | 1.8% | 0.6% | 6.2% | 2.9% |
| US 500 | 5.0% | 1.5% | 6.2% | 5.3% |
| US 2000 | 7.9% | 2.1% | 7.2% | 7.2% |
| UK 100, France 40, EU 50 | 6.2-6.8% | 3.6-4.7% | 7-10% | 7-11% |
| Hong Kong 50 | 9.8% | 3.5% | 7.3% | 8.6% |
| Oil (WTI, Brent), with 7 dollars a lot | 11.5%, 9.8% | 8.6%, 7.7% | 17-20% | 16-19% |
| Oil without commission | 3.6%, 1.8% | | | |
| Sixteen currency pairs (median) | 9.5% (7.4-19.4%) | | | |

The expectation holds for part of the list: gold and four of the indices cost about 2% of an
hourly move, a fifth of what currencies cost. The last year flatters the metals (they moved
far more than usual); the 2023-26 column is the fairer figure. Index spreads are nearly fixed
steps (DE40: 2.0 points at night, 0.5 by day, 0.8 in the evening).

### Step 2, the chart-pattern rules (`mkt_patterns.log`): none reaches the bar

Fourteen markets, 2015/16 to 2026, 107,242 trades, each risking 1R for 2R.

| Pattern | Trades | Before costs | After costs | Per-day t |
| --- | --- | --- | --- | --- |
| 1. False breakout of yesterday's high / low | 10,945 | +0.007R | −0.131R | −9.5 |
| 2. False breakout of the night range | 15,397 | −0.012R | −0.166R | −12.7 |
| 3. Bounce at yesterday's high / low | 1,175 | −0.021R | −0.118R | −3.2 |
| 4. Bounce at a round number | 14,279 | −0.018R | −0.115R | −10.5 |
| 5. Breakout of the night range | 16,918 | 0.000R | −0.115R | −7.6 |
| 6. Breakout of yesterday's high / low | 19,263 | +0.007R | −0.071R | −5.3 |
| 7. Trend with a pullback (held overnight, swaps included) | 13,682 | −0.051R | −0.149R | −9.8 |
| 8. False breakout of the range before the home session | 6,787 | −0.028R | −0.088R | −5.4 |
| 9. Breakout of the range before the home session | 8,796 | +0.009R | −0.030R | −2.2 |

No rule is positive in any period, and none has an edge before costs: taken on every
occurrence these set-ups are a coin flip here too. On the cheapest markets (DE40, gold, JP225,
US30, USTEC) the rules end close to zero after costs, as a coin flip with small costs would; on
oil, silver and the European indices at night the costs do the rest. (Costs per trade look
large in R because the stop of a pattern trade is often well under one hourly ATR.)

### Step 3, the learning model (`markets_icm.sh`, `mkt_verdict.log`): no cell reaches the bar

Fourteen markets, unseen years April 2020 to November 2026, a new model every year, three seeds.
Per trade after costs, average of the seeds:

| Bucket | M1: stop and target, flat at 23:00 | M2: in for four hours |
| --- | --- | --- |
| Most confident 10% | −0.030R (t = −2.5) | −0.019R (t = −1.2) |
| Most confident 5% | −0.023R | −0.023R |
| Most confident 2% | −0.020R | +0.002R |
| Most confident 1% | −0.023R (t = −0.7) | +0.029R (t = +0.7) |

None of the eight cells clears even the first check (per-day t of 3). The best, M2's most
confident 1%, passes two of five: positive in both blocks of years and not negative with
doubled costs, but t = 0.7, one seed below zero up to 2021, and it is four fifths buys while
its sells lose (−0.12R) - stock indices went up over these years.

What the yardsticks show, most confident 10%:

| | M1 | M2 |
| --- | --- | --- |
| Choosing the side is worth | +0.047R (per-day t = +4.0) | +0.024R (t = +1.6) |
| A trade at the moments the model picks costs | 0.077R | 0.043R |
| Against all entries in the same market, hour and side | +0.043R | +0.023R |

**Reading it.** The same picture as on currencies: the model reads direction a little (about
0.05R a trade for M1, far beyond chance), and costs take more than that. The low cost of
these markets does not reach the model's trades: M1 trades mostly in the quiet night hours
(02:00-05:00 on the broker's clock), where index spreads are two to four times their day
level and the hourly move is small, and a quarter of its trades are oil, charged the cautious
commission. At the moments it picks, a trade costs as much as on currencies. Restricting it to
the cheap markets and hours would be a choice made after seeing this, so it is not done here;
it would need its own test, written down first, on years this one did not use.

### Step 4: only the cheap markets, in their own hours (plan written down 28 November 2026, before any run)

**Why.** Step 3 showed the model reads direction a little (+0.05R a trade) but trades where a
trade is dear. This test asks one question: does the model earn its costs when it may only
trade where trading is cheap? The idea came from looking at step 3, so it must be judged on
data that step 3 never judged.

**Which data judges it.** Every year from 2020 on was judged in step 3. The years before
(April 2016 to December 2019) were only ever training data: no prediction on them was looked at.
So the test runs backwards: the model is trained on 2020-2026 (minus a purge gap) and judged on
2016-2019. Its features only use the past of each bar, as always; what it learns comes from
later years. That is not how a bot would trade, so passing here is a gate, not a result: a
cell that clears the bar goes on to a paper test forward in time (new data the user exports
every month), and only after that could anything be proposed for the bot.

**Fixed here.**
- Markets: XAUUSD, USTEC, US30, DE40, JP225 (the five whose round trip cost about 2% of an
  hourly move over the last year, step 1). No oil, silver or other indices.
- Entries only on bars that open in the market's home session as already fixed in `common.py`
  (HOME): gold 15-20, USTEC and US30 16-22, DE40 10-18, JP225 3-8 on the broker's clock. The
  model only learns from and is only judged on those bars.
- Everything else exactly as step 3: settings M1 (stop and target 1.5 ATR, flat at 23:00) and
  M2 (in for four hours), clock and day-trader features, seeds 7, 11 and 23, costs as measured,
  a stress run with doubled spreads and slippage, the same yardsticks.
- Only four cells count: the most confident 10% and 5% of M1 and M2 (the largest samples; the
  2% and 1% buckets are printed for information only).
- Amended before the first run (found while writing the code): the clock feature "habit" (each
  market's average move at this hour over the last three years) is left out, because when
  judging backwards it would carry test-year outcomes into the training rows of 2020-2022. The
  broker hour stays. Training starts at least 30 days after the test years, so that no feature
  window reaches back into them.

**The bar.** With four cells, a per-day t-value of 2.5 turns up by luck about once in twenty
test rounds. A cell clears the bar only if
1. its per-day t-value on the average of the three seeds is at least 2.5;
2. it is positive in 2016-2017 and in 2018-2019;
3. every seed is positive in both blocks;
4. sells do not lose, and it beats the same sides entered at random times;
5. it is not negative with doubled spreads and slippage.

**Expectation, written down first.** Low. Three and a half years at a few trades a day give
a per-day t of about 1 for an edge of 0.03R; only an edge of 0.08R or more can reach 2.5 here.
If no cell clears the bar, this line of research is closed.

**Result (28 November 2026, `cheap_icm.sh`, `cheap_verdict.log`): no counted cell clears the bar.**
The judged years ran from February 2016 (where the hourly history starts) to December 2019.

| Counted cell, average of three seeds | Per trade after costs | Per-day t | Checks passed |
| --- | --- | --- | --- |
| M1, most confident 10% (1,858 trades a seed) | −0.024R | −1.1 | none |
| M1, most confident 5% | −0.037R | −1.3 | none |
| M2, most confident 10% (1,056 trades a seed) | +0.004R | +0.1 | none |
| M2, most confident 5% | +0.031R | +0.6 | 5 only |

As fixed beforehand, this line is closed. M2 again buys almost only (85-90%), and its sells
lose about 0.19R: stock indices rising, not skill. What choosing the side was worth (M1,
most confident 10%): +0.040R (per-day t +2.0), against a cost of 0.063R at the chosen moments -
lower than in step 3 (0.077R), still more than the skill.

For information only (a bucket that does not count): M1's most confident 1%, about 150
trades a seed in four years, made +0.122R (per-day t +1.9), positive in both halves for every
seed, and choosing its side was worth +0.18R (t +2.9). It fails the bar twice (t below 2.5,
and −0.03R with doubled costs), it trades once a week, and it is one bucket out of sixteen
printed: the same shape as the stacking candidate that turned out to be luck. It is written
down here, not followed.

## The research queue (set up 28 November 2026)

From here on experiments run from a queue on the server, around the clock, one at a time
(`runner.py`, a systemd service). A job is a small file in `queue/` naming a script whose plan
and bar are already in this README; the runner starts it next to the bot, keeps the log, and
writes the outcome to the journal the terminal shows (`journal.json` plus what finished since).
Every night until T (below) it also files the newest hourly bars of the bot's own broker feed in `live/`, so
that later tests can be judged on prices no model here has seen.

Two tests were queued first. Both are well-documented effects rather than searches, and both
have their rules, costs and bar fixed here, before any run.

### The final test's prices (rule fixed before T)

The final test of the lab (`docs/holdout-fase1.md`) is judged on prices that nobody has used. Its
moment T is Friday 15 January 2027 17:00 New York (22:00 UTC, `cutoff.py`); its first scored week
starts on 31 January, and the two weeks of rest before that are protected too. From T until the
outcome of that test is on record, no new price reaches this folder:

- `runner.py` no longer asks the bot for prices, so `live/` stops growing. The final test does not
  need it: it takes its prices from the broker after its window has ended.
- The daily download (`fetch_daily`) leaves its files as they are, and both imports of a broker
  export stop at once.
- Experiments have no network, already before T. A script that wants to refresh a file (daily prices,
  interest rates, inflation) says so and uses the file it has.
- A program cannot stop a person: nobody, no AI agent either, copies prices from T on into this folder
  (a broker export, the bot's history, a download), starts a research container with a network, or works
  out how a rule is doing on them.
- What this file plans on newer prices waits until that outcome is on record: the paper test forward in
  time on a new export, and a candidate of the search that has to hold on prices that did not exist yet.

### Trend following across all markets (`trend_all.py`; plan written down before the run)

Trend following lost on currencies alone (above). Its published strength is in spreading over
unrelated markets, so: the 16 currency pairs, gold, silver and the ten stock indices with at
least six years of daily bars, on the broker's daily closes. Oil is left out: its financing
follows the futures curve, and today's swap cannot stand for the past.

- Signal, as before: the average of the signs of the past 21, 63 and 252 trading days; each
  market sized to the same risk (60-day volatility); decided on yesterday's close; rebalanced
  once a week.
- Trading costs: half the measured round trip (spread, commission, slippage) per unit traded.
- Financing every calendar night. Currency pairs: the interest difference from central-bank
  rates, minus the broker's mark-up of 1.1% a year. Gold, silver and indices: a buyer pays
  the central-bank rate of the market's currency plus the broker's mark-up, a seller receives
  that rate minus the mark-up; the mark-up is read from the broker's own swap today (half the
  gap between what a buyer and a seller pay: under 1% for metals, about 5.5% for indices).
- Period: from the first day with ten markets; also shown from 2013, when every group is there.

**The bar.** After all costs: a Sharpe ratio of at least 0.5 with a t-value of at least 2.5
over the whole period, positive in both halves, and at least 0.3 from 2013. Only this one
configuration counts; single look-backs are printed for information.

### The turn of the month on stock indices (`turn_of_month.py`; plan written down before the run)

A long-documented calendar effect: stock indices have earned much of their rise on the last
trading day of the month and the first three of the next. Rule: hold each of the ten indices
for exactly those four days (in at the close before the last trading day, out at the close of
the third day of the new month), and nothing else.

- Prices: the broker's daily closes. Cost: one round trip a month at the spread measured at
  22:00 on the broker's clock, plus slippage.
- Financing: a buyer pays the central-bank rate plus the broker's index mark-up for every
  calendar night held. Dividends are not credited (against the trade; DE40 pays none out).
- One result a month: the equal-weighted basket of the indices.

**The bar.** After costs and financing the basket's monthly result must be positive with a
t-value of at least 2.5 and positive in both halves; and the four days must beat the other
days of the month (difference in mean daily return, t at least 2), or it is only the market
going up. One cell; other windows and single indices are printed for information.

**Results (28 November 2026, run by the queue): neither reaches its bar.**

| Trend following, 24 markets, 2000-2026 | Per year | Sharpe |
| --- | --- | --- |
| Before costs | +0.6% | +0.15 |
| After spread, commission and slippage | +0.5% | +0.12 |
| After financing as well | −0.7% | −0.16 (t = −0.9) |
| The same from 2013, every group present | −1.8% | −0.44 |

Spreading over more markets does not rescue it: there is hardly a trend premium here before
costs, and the broker's financing (5.5% a year on indices) turns it negative. Metals and
indices alone: Sharpe −0.52.

| Turn of the month, basket of ten indices, 171 months | Per month |
| --- | --- |
| The four days, before costs | +0.061% (t = +0.4) |
| After the round trip and financing | −0.075% (t = −0.5) |
| Mean daily move on the four days / on other days | +0.024% / +0.047% (t = −0.6) |

In 2012-2026 the four days were no better than any other day; the effect from the older
literature is not in this data, before costs or after.

## The standing search, and refining what shows promise (plan written down 28 November 2026, before any run on real prices)

The owner asked for research that never stops, and for anything with a small edge or some
promise to be looked into further and refined, while the main search keeps running. The queue
above runs out of work; this does not. Two lanes run side by side on the server, next to the bot,
each on part of one processor (`runner.py`, `search.py`):

**Lane 1, the main search (always running).** Simple trading rules, tried one after another
from a fixed list, in a fixed shuffled order:

- Level A, one signal (207): the price against N hours ago; a fast average against a slow one;
  a breakout of the last N hours (held to the opposite break, or to the middle of the band);
  far from the N-hour average (while far, or held back to the average); RSI extremes; the
  direction of the last days; the opening gap; the first hours of the day or of the home
  session; what US500, gold, EUR/USD, USD/JPY, DE40 or oil did in the last hours; a fixed hour
  of the day; a fixed day of the week.
- Level B, two signals of different kinds that have to agree (some 5,000); level C, three (far
  more: months of work).
- Every signal is tried followed and reversed; with the 480-hour trend, against it, or either;
  buys, sells or both; in Asian, European or US hours, the market's home session, outside it,
  or always; after restless days, calm days, or any; on one weekday or all. On each of the 26
  markets with at least six years of hourly bars (12 currency pairs, 10 stock indices, gold,
  silver, two oils) and on four groups (currencies, indices, metals and oil, everything).
- Each market is sized to the same daily swing (1%, from the 60 days before). A position is
  decided on the close of an hour and taken at the next open. Bars are bid prices: every unit
  bought pays the spread measured for that hour of the broker's clock, a sale pays none;
  commission and slippage on both ends; financing every night (central-bank rates and the
  broker's mark-up for currencies, the broker's own swap and dividends for the rest). No dealing
  in the rollover hours (23:00-02:00) on currencies, nor where the spread at the top of the
  hour was never measured, on the first bar after a break or on the day's last bar.
- A result counts twice: the money, and the money beyond what the market's drift explains (a
  buy-only rule in a rising market is no skill). The weaker of the two is the one judged.

Three sieves on three separate stretches of history: the **search stretch** (to 2019), the
**check stretch** (2020-2022) and the **final stretch** (2023 to now). Each rule needs 100 round
trips per market on the search stretch and 30 on each of the others.

| Level | Search (t) | Check (t) | Final (t) | Then |
| --- | --- | --- | --- | --- |
| A | 3.0 | 2.5 | 2.5 | positive with spreads and slippage doubled |
| B | 3.5 | 3.0 | 2.5 | the same |
| C | 4.0 | 3.0 | 3.0 | the same |

The final stretch is looked at only for rules that cleared the first two. With independent
rules and no edge anywhere, about 0.7 rules per level would still clear all three by luck; the
runs count how many rules each sieve saw so that this can be read against the result, and the
same search on placebo prices (below) shows the real rate.

**Lane 2, refining what shows promise.** A rule has promise when it cleared the first sieve and
reached t = 1.5 on the check stretch (including everything that cleared the second sieve: the
small edges). Rules of the same kinds of signal, market and direction count as one. Best first,
each is refined:

- one step at a time: one setting of a signal a step up or down (a look-back about 1.5 times
  shorter or longer, a threshold 5 points), or one filter changed; the step that improves the
  result on the search and check stretches together the most (by at least 0.1 in t) is taken;
  at most eight steps;
- the rule it ends on must reach t = 2.5 on those two stretches, and must sit on a plateau: the
  median of its neighbours (its settings a step up or down) at least half its result. A lone
  peak is luck;
- only then is it looked at, once, on the final stretch, which refining never sees. **The bar:**
  t of at least 3.0 and a Sharpe ratio of at least 0.5 there (the weaker of money and beyond
  drift), and positive with spreads and slippage doubled. That makes it a candidate, no more.
- The self-test already shows why the final look is the one that counts: on made-up random
  prices refining took a rule from t = −0.4 to t = 2.7 on the stretches it was tuned on, and it
  fell away on the final stretch.

Expected by luck: each final look passes with chance 0.13%, so one false candidate in about 750
refinements. **A candidate trades nothing.** It is written down with the date it was found and
then has to hold on prices that did not exist yet (the nightly archive of the bot's own feed,
for currencies; a new MetaTrader export for the rest) before the owner is asked whether the bot
may trade it on its demo account.

**Placebo.** When lane 2 has nothing waiting, it runs the same search and refining on placebo
prices: the real bars with the direction of each one flipped at random (the size of every move
and the clock stay, anything about direction is gone). Whatever clears a sieve there cleared it
by luck; those counts are the yardstick for the real ones.

What is shown in the terminal's Lab view: what each lane is doing, how many rules went through
each sieve next to what luck alone would give, the refinements (before → after, and what the
final stretch said) and every candidate.

## Candlestick patterns (`candles.py`; plan written down 28 November 2026, before any run on real prices)

The owner asked whether the bot could learn to trade candlestick patterns. Chart patterns as fixed
rules lost after costs (above), and earlier studies mostly found no edge in candlesticks after
costs either; they have not been tested here on their own, so they are now, in three parts, on the
same 26 markets, costs, financing and stretches as the standing search (`search.py`).

Ten patterns, each with its bullish and its bearish form, as the textbooks draw them; "after a
fall" means the previous close was below its 10-candle average, "after a rise" above it; a candle
must span at least half its ATR unless the pattern says otherwise:

1. hammer after a fall / shooting star after a rise (a lower or upper wick of at least twice the body);
2. inverted hammer after a fall / hanging man after a rise (the same shapes, read the other way);
3. engulfing (the body swallows the previous, opposite body);
4. piercing line / dark cloud cover (into the previous long body, past its middle);
5. morning / evening star (long body, small body, a close past the middle of the first);
6. three white soldiers / three black crows (three strong bodies the same way, small wicks against);
7. harami (a small opposite body inside a long one);
8. doji after a move (body at most a tenth of the range; expect a turn);
9. marubozu (all body, at least one ATR; expect more of the same);
10. tweezer bottom / top (two candles with the same low or high, the second turning).

On hourly, 4-hour (from 00:00 on the broker's clock) and daily (the broker's trading day) candles,
built from the hourly bars. A position is taken at the open after the pattern's candle and held
for a number of candles of that timeframe; a newer pattern takes over.

**Part 1, the textbook rules.** Every pattern on every timeframe, held three candles, no filters,
on all markets together: 30 rules. Each is shown before and after costs over the whole period.
**The bar:** after all costs t of at least 2.5 on the check stretch and on the final stretch, a
Sharpe ratio of at least 0.5 on the final stretch (the weaker of money and beyond drift each
time), and positive with spreads and slippage doubled. By luck about 0.001 of the 30 would pass.

**Part 2, the sieves.** The same patterns, held 1, 3, 6 or 12 candles (120 signals), through the
three sieves of the standing search at level A, with all its filters. Promising rules go to the
refining lane like those of the main search, under the same rules and the same final bar.

**Part 3, a model that learns candle shapes.** No pattern names: the shape of the last three
candles (body, wicks and range in ATRs, where the close sits in the range), the gap, and the price
against its 10- and 50-candle averages. A LightGBM model per group (currencies, indices, metals and
oil) and timeframe (hourly, 4-hour) learns from the search stretch only (to 2019) whether the
price is higher three candles later. It trades when its prediction is in the top or bottom tenth
of what it predicted on that stretch, for three candles. Three seeds (7, 11, 23). **The bar:** as
in part 1, in all three seeds. Six cells; by luck well under one in a hundred runs.

A pass anywhere makes a candidate, no more: as everywhere in this folder, it trades nothing until
it has held on prices that did not exist when it was found, and then only if the owner says so.

**Results (run 28-29 November 2026, checked and completed 30 November): nothing reaches its bar.**

Part 1, the 30 textbook rules: none passes. Before costs they make between -3.1% and +0.9% a year
(on positions sized to a daily swing of 1% per market); 13 of the 30 are above zero. After costs
29 of 30 lose; the morning / evening star on daily candles ends at +0.1%.

| After all costs, a year | Range over the ten patterns |
| --- | --- |
| Hourly candles | -15.5% to -1.4% |
| 4-hour candles | -4.1% to -0.5% |
| Daily candles | -1.7% to +0.1% |

Part 2, the sieves: 893,960 variants. 129 clear the first sieve (luck without costs would give
about 1,207), 1 the second, none all three. The 8 promising rules counted as 7 for the refining
lane; refined, all 7 fell away on the final stretch.

Part 3, the model: no cell passes, in any of the 18 runs. Averages of the three seeds, a year:

| Candles, group | Years it learned on, before costs | Unseen years (2020 on), before costs | Unseen years, after costs |
| --- | --- | --- | --- |
| Hourly, currencies | +31.5% | +5.8% (t = 3.1 to 3.4) | -13.6% |
| Hourly, indices | +78.5% | +2.1% (t = 0.3 to 1.2) | -11.4% |
| Hourly, metals and oil | +118.7% | -1.9% (t = -1.3 to 0.2) | -32.0% |
| 4-hour, currencies | +49.6% | +1.1% (t = 0.4 to 1.0) | -6.1% |
| 4-hour, indices | +74.4% | +1.9% (t = 0.6 to 1.2) | -4.0% |
| 4-hour, metals and oil | +88.0% | -2.7% (t = -1.7 to -0.5) | -10.2% |

Nearly all of what the model earned on the years it learned from was memory. After costs the
unseen years are negative in 18 of 18 runs. Only hourly currencies keep something before costs
(+5.8%); a third of what trading it costs. Whether that is knowledge of direction or comes from
the bars being bid prices (a spread that opens and closes looks like a small move) was not
tested, and does not matter for trading it.

Two slips, neither of which changes a verdict:

- The self-test on made-up prices was cut off when the working session closed, and the run went on
  without it. It was run to the end on 30 November with the same `search.py` and passes: 2,943
  signals, the candlestick ones among them, do not change when the future is cut off. Hammer,
  engulfing, doji and shooting star are recognised on hand-drawn candles; the other shapes were
  not checked that way, and the test does not cover the model of part 3.
- The first summary gave the model's result over the whole period (+42% before costs, +3.9%
  after), which includes the years it learned from. `candles.py` now reports the unseen years
  (`ONLY_MODEL=1` repeats part 3 alone); the journal was corrected. The bar only ever used the
  check and final stretches, and the repeat gives the same t-values there.

## What the big players hold: the COT report (`cot.py`; plan written down 30 November 2026, before any result was computed)

Everything above looks at prices, and most of it trades so often that costs eat what is there.
This is the first test on other information, at no more than one decision a week: the weekly
Commitments of Traders report of the US regulator (CFTC), which shows what large speculators
hold in currency futures. Only the files' dates and columns were looked at before this was written.

**What is known.** Klitgaard and Weir (New York Fed, 2004) found that changes in speculators'
positions move together with the exchange rate in the same week but do not predict the next one.
A study by the Reserve Bank of Australia (RDP 2004-07) reads speculators' profits in these futures
as possibly a premium that hedgers pay them. Many traders do the opposite and bet against
extreme positions. So there are three rules, each with its direction fixed here; a rule that
loses is not turned round.

**Data.** The legacy report, futures only, from the CFTC's public data service, for EUR, JPY, GBP,
CHF, CAD, AUD and NZD, from January 2001 (weekly publication began in 2000; before 1999 the euro's
code holds another contract, the ECU). The measure is (speculators' longs - shorts) / open
interest, "speculators" being the report's non-commercial group. All these futures are quoted in
dollars per unit, so a net long means they expect that currency to rise against the dollar.

**When a report may be used.** It shows positions on a Tuesday and normally appears on Friday
(Monday after some holidays). It is used on the close of the first trading day at least **eight
days** after the date it describes. Where publication was disrupted, also not before the day after
it appeared, from the CFTC's own announcements:

- 2013 shutdown: reports of 1 to 29 October. Publication resumed piece by piece from 25 October
  and was expected back on schedule with the release of 8 November, so all of them count as
  published on 8 November;
- 2018-2019 shutdown: reports of 24 December to 5 March, published one by one on Fridays and
  Tuesdays from 1 February to 8 March, as the CFTC announced;
- 2023, the cyber incident at ION: reports of 31 January to 14 March, published 24 February to 21 March;
- 2025 shutdown: reports of 30 September to 23 December, published 19 November to 29 December.

Files downloaded now can hold later corrections; that cannot be undone and is taken as small.

**The three rules.** A currency takes part when it has the latest report and at least 90% of the
reports its look-back needs; ranking needs at least five currencies.

1. **Follow the level** (a premium paid to speculators): the average position over 52 weeks; buy
   the two highest currencies against the dollar, sell the two lowest.
2. **Fade the extremes:** where the position stands between its lowest (0) and highest (1) of the
   past 156 weeks; at 0.9 or more sell the currency until it is back at 0.5, at 0.1 or less buy it
   until it is back at 0.5. Each currency on its own.
3. **Follow the change:** the change in position over 13 weeks; buy the two that rose most, sell
   the two that fell most.

Every position is sized to equal risk (60-day volatility up to the day before; the target for the
whole is the 10% a year of the trend test). Positions and sizes change only when a new report
may be used. From 1 February 2004 (when rule 2 has its three years) to the end of the prices.

**Costs,** as in the trend test: half the measured round trip (spread, commission, slippage) for
every unit traded; every calendar night the interest difference from central-bank rates, minus the
broker's mark-up on currencies, read from its own swap rates.

**Prices.** The broker's daily closes decide. Its USD/CAD history starts in 2025, so CAD is left
out there: six currencies. The second source is Yahoo's daily closes with all seven.

**The bar,** for each rule, after all costs, on the broker's closes:

- a Sharpe ratio of at least 0.5 with a t-value of at least 2.5;
- positive in both halves, and a Sharpe ratio of at least 0.3 from 2016;
- a Sharpe ratio of at least 0.3 on Yahoo's closes;
- positive with trading costs and the broker's mark-up doubled;
- on a plateau: the median Sharpe ratio of its four neighbours at least 0.25. Rule 1: 26 or 104
  weeks, one or three currencies each way. Rule 2: 104 or 208 weeks, limits 0.8 / 0.2 or
  0.95 / 0.05. Rule 3: 8 or 26 weeks, one or three currencies each way.

By luck alone one of three rules reaches t = 2.5 in about 2% of cases; the other conditions make
it rarer. For information only, never to pick a rule: the result before costs, each half, the
neighbours, the same rule with its decisions shifted to other weeks (500 shifts of at least a
year: how many do at least as well), and its likeness to plain carry (buy the two highest
interest rates, sell the two lowest), because speculators like high interest too.

A pass makes a candidate, no more. It then has to hold on reports and prices that do not exist
yet, and it trades only if the owner says so. The self-test has to pass in full before the test
on real data is started: no report used too early, no signal that changes when the future is cut
off, the result equal to a day-by-day calculation, and planted effects found with the right sign
in every currency.

**Results (30 November 2026, run by the queue after the self-test had passed in full): none of the
three rules reaches its bar; each fails all seven conditions.** February 2004 to November 2026,
1,188 decisions, the broker's closes unless noted:

| Rule | A year before costs | A year after all costs | Sharpe after costs | Sharpe on Yahoo's closes | Median Sharpe of the neighbours |
| --- | --- | --- | --- | --- | --- |
| Follow the level | -0.1% | -0.2% | -0.08 (t = -0.4) | -0.15 | -0.10 |
| Fade the extremes | -0.5% | -1.5% | -0.39 (t = -1.9) | -0.35 | -0.37 |
| Follow the change | -1.2% | -2.1% | -0.76 (t = -3.7) | -0.60 | -0.55 |

- Costs are not what sinks them: all three lose before costs, and at one decision a week the
  spread, commission and slippage take 0.1% a year or less. All twelve neighbours are negative.
- Following the level is partly carry in disguise (likeness +0.45). Plain carry on the same
  currencies and decisions comes to a Sharpe ratio of +0.04 after costs.
- Following the change loses even before costs (Sharpe -0.43, t = -2.1), and 99% of its 500
  shifted versions do at least as well. Turning it round was ruled out beforehand, and it would not
  help: some +1.2% a year before costs, less 0.1% for trading and about 0.8% for the broker's
  mark-up on overnight interest, leaves about +0.3% a year (Sharpe about 0.1).

This fits Klitgaard and Weir: positions move with the exchange rate; they do not predict it. It is
the first test here on information other than prices, and it says that this report, used these
three ways, does not help.

## The bot's own lab: do its best rules hold on older years? (`labcheck.ts`, `labcheck.py`; plan written down 30 November 2026, before any run)

The owner saw that the six best rules of the bot's lab are positive in all three columns (practice,
check, unseen) and asked to build on them. The unseen column cannot answer whether they work:

- the lab has tried 4.6 million rules, and a rule only gets its tick, and a place at the top, when
  that column is **positive** (`gates` and `leaderboardOrder` in `src/core/lab.ts`). Six plus signs
  there are the result of the selection;
- it rests on 36 to 100 trades a rule; the six t-values run from 0.15 to 0.77.

**Years the lab has not seen.** It searches 17,999 hourly bars a pair of the bot's broker, back
to late December 2023 (the files it used before start in February 2024). IC Markets' hourly
history goes back to 2010-2011 for twelve of its sixteen pairs. The test uses those twelve, and
only bars **before 1 October 2023**: nearly three months clear of what the lab saw.

**The rules,** frozen in `labcheck_rules.json` as they stood in the bot's state on 30 November 2026:
the six on the owner's screenshot (EMA 57/115, BB(14, 3.2), EMA 50/133, BB(12, 3), BB(17, 3.5),
RSI(29) 29/73), and the other 18 of the lab's list of 24. Nothing about them is changed or tuned here.

**The same measurement.** `labcheck.ts` runs the bot's own backtester with exactly the lab's
settings (its spreads, commission, stop slippage, filters). Two checks come first: its results
must equal those of the lab's own function, trade for trade, and on the lab's former price files
(2024-2026, not test data) the six must come out much as the lab reports them.

**Costs the lab leaves out,** added afterwards for every trade (`labcheck.py`):

- the spread measured per hour of the broker's clock, wherever it is wider than the lab's fixed
  one (a buy pays it at its entry, a sell at its exit); it is never charged less than the lab does.
  A wider spread that would have set off a sell's stop earlier is not modelled;
- interest for every night held: the difference between the two central-bank rates and the
  broker's mark-up (1.04% a year), three nights on the night to Thursday.

**Judging.** Results are in R (profit divided by the money at risk). Trades in different pairs
overlap, so t-values are taken over weeks: the sum of R of the trades opened in a week, every
week of the period counted, weeks without trades as zero.

- **The main question, one test: the six together.** All their trades in one pile: the average
  R per trade after all costs positive, a weekly t of at least 2.0, and positive in both halves.
- **Each rule by itself** is a candidate only if, after all costs: at least 200 trades; an average
  R above zero with a weekly t of at least 2.5 (the six) or 3.0 (the other 18); positive in both
  halves; positive in at least 60% of the pairs with 20 trades or more; and, for the six, its
  neighbours hold: the median of the average R of rules with one number 10% up or down (each
  setting of the signal, the stop, the target) is above zero.

For information only: the result with the lab's costs alone, and 300 rules drawn at random from
the lab's own search space (seed 2026) on the same data and costs: how many of those with at
least 200 trades do better than the six? That shows whether the lab's picks are better than luck.

A pass makes a candidate, no more: it then has to hold on prices that do not exist yet. A fail
ends the matter for that rule. It is not tuned on these years until it passes, because then the
years would no longer be unseen. Nothing here changes the bot.

**Results (30 November 2026): the six lose on the older years, together and one by one, and none of
the 24 frozen rules reaches its bar.** Twelve pairs, September 2010 to September 2023.

The checks first. On the lab's former files all 24 rules give the lab's own results trade for
trade, so the engine is the lab's. Those files cover nearly the same years as the lab's present
ones from another price source, and five of the six come out much as the lab reports them on
practice and check; the RSI rule does not (+0.04R and +0.02R instead of +0.21R and +0.28R, on a
similar number of trades). The unseen column is below zero there for three of the six: those plus
signs depend even on whose prices are used.

**The six together** (6,811 trades): -0.069R a trade with the lab's costs; wider spreads take
0.009R more and interest 0.012R; **-0.090R after all costs, weekly t = -4.4**, both halves
negative (-0.093R and -0.087R). Average R a trade:

| Rule | The lab's "unseen" column | Trades on older years | Older years, the lab's costs | Older years, all costs | Pairs above zero |
| --- | --- | --- | --- | --- | --- |
| EMA 57/115 cross | +0.066 | 1,633 | -0.048 | -0.072 (t = -3.0) | 1 of 12 |
| BB(14, 3.2) reversion | +0.030 | 1,096 | -0.092 | -0.110 (t = -2.6) | 2 of 12 |
| EMA 50/133 cross | +0.013 | 1,268 | -0.047 | -0.074 (t = -2.8) | 3 of 12 |
| BB(12, 3) reversion | +0.054 | 1,070 | -0.062 | -0.078 (t = -2.2) | 1 of 12 |
| BB(17, 3.5) reversion | +0.034 | 980 | -0.103 | -0.125 (t = -2.3) | 2 of 12 |
| RSI(29) 29/73 reversion | +0.061 | 764 | -0.083 | -0.096 (t = -2.5) | 3 of 12 |

Both halves and the median of the neighbours are negative for all six.

Of the other 18, two end above zero after all costs, BB(10, 2.7) reversion (+0.052R) and
EMA 19/234 cross (+0.018R), each because of a single trade: a sale of EUR/CHF opened in the last
days of December 2014 and held into the Swiss franc's shock of 15 January 2015 (+225R and +156R).
Without that one trade they make -0.072R and -0.038R at the lab's costs, and only 2 and 3 of the
12 pairs are above zero. No backtest can tell how such an order would have been filled that day.

For information, at the lab's costs: 276 of the 300 random rules made 200 trades or more and
average -0.117R, the best tenth -0.033R or better; the average of the six rules is -0.073R, and
42% of those random rules do at least as well. The lab's pick of six is not clearly better than luck.

So the plus signs in the unseen column came from the selection: among 4.6 million rules some are
positive in any 20% of the data, and the list shows only those. Building on these six would be
building on luck. The frozen rules are closed.

## Four traps this folder already fell into

1. **Asking the data source for "all" daily history returns monthly bars.** The first trend
   test ran on 277 rows per pair and reported a Sharpe above 5. `fetch_daily` now asks in
   4-year pieces and `trend_daily.py` refuses data with fewer than 200 bars a year.
2. **The source's daily open / high / low are not a normal bar.** Since about 2011 its daily
   "close" is the price at the start of the day and the high and low cover the day after. A
   first version of `ml_daily.py` built features on them and "earned" 190% a year. Daily work
   uses the close column only. Hourly bars were checked and are normal.

3. **Broker bars are bid prices, and the bid drops when the spread opens up.** Around the daily
   rollover the spread goes from a fraction of a pip to 5-28 pips for a few minutes. The bid
   sinks without the market moving, and comes back. A test that buys at "bid at the open plus
   the hour's average spread" in the hour after the rollover buys far below the real ask and
   books the recovery as profit. The first hourly run on broker data made +0.11R per trade with
   t = 6.8; the breakdown by entry hour showed a third of the trades in that one hour at
   +0.32R and nothing anywhere else. `ml_lab.py` now prints that breakdown for every run, and
   `SKIP_HOURS` / `FLAT_HOUR` keep trades away from the rollover.

One more slip, without effect on the conclusions: `trend_daily.py` refreshes Yahoo files in the
folder it is given, and so replaced the four short broker files in `icm/daily` after the other
tests had run. `NOFETCH=1` now keeps it away from broker data; the trend figures above are from
the rerun on broker closes only.

4. **One good cell out of sixteen.** The stacking candidate was chosen by a rule fixed in
   advance and still confirmed on five unseen years (+0.09R a trade). It was nevertheless
   luck: it was the only one of sixteen neighbouring settings that stayed positive, and it
   vanished with another random seed. A confirmation on unseen years is necessary, not
   sufficient; neighbours and seeds have to agree.

A result that looks too good is a bug until proven otherwise: `ml_daily.py` prints a warning
when a model ranks better than any honest daily model can.

## Running

```sh
# on the server, next to the bot
# No network in any of these. From T on they run on the files that are here: no new export, no copy and no
# import (the lines marked "before T only"), until the outcome of the final test ("The final test's prices" above).
cd /opt/neonfx-research
./run.sh trend   trend_daily.py daily     # writes trend.log
./run.sh ml      ml_hourly.py   hourly    # hourly CSVs as written by scripts/fetch-history.mjs; copied here before T only
./run.sh signal  ml_signal.py   hourly
./run.sh mldaily ml_daily.py    daily
./variants.sh; ./variants2.sh             # the learning model on Yahoo data, several time scales

# broker data, before T only: run mt5/NeonfxExport.mq5 in MetaTrader 5, copy MQL5/Files/neonfx/* to icm_raw/
docker run --rm --network none -v /opt/neonfx-research:/work -w /work neonfx-research python icm_import.py icm_raw icm hourly
./variants_icm.sh                         # the pre-registered tests
./check_icm.sh; ./check2_icm.sh           # where the hourly result comes from; away from the rollover
docker run --rm --network none -v /opt/neonfx-research:/work -w /work neonfx-research python carry_daily.py icm/daily rates icm_raw/meta.csv
docker run --rm --network none -v /opt/neonfx-research:/work -w /work neonfx-research python fx_styles.py icm/daily rates icm_raw/meta.csv
docker run --rm --network none -e SPREADS=/work/icm/spreads.json -v /opt/neonfx-research:/work -w /work neonfx-research python clock_effects.py icm/hourly rates icm_raw/meta.csv
./stack_icm.sh                            # the learning model with clock features, intraday with a fixed holding time
./fx_matched.sh                           # direction or cheap moments? the same runs with two more yardsticks
./fx_books.sh                             # three seeds with every trade written down, then:
docker run --rm --network none -v /opt/neonfx-research:/work -w /work neonfx-research python whatif_costs.py fxbooks icm/spreads.json

# gold, oil and stock indices, before T only: run mt5/NeonfxExportMarkets.mq5 in MetaTrader 5, copy MQL5/Files/neonfx_markets/* to mkt_raw/
# (mt5/NeonfxSpreads.mq5 measures the spread of named markets again when their ticks came too late)
docker run --rm --network none -v /opt/neonfx-research:/work -w /work neonfx-research python icm_import_markets.py mkt_raw mkt
./markets_icm.sh                          # costs against the hourly move, the pattern rules, the learning model, the verdict

# the COT report: cot/ holds one CSV per currency from the CFTC's public data service (legacy report, futures only)
docker run --rm --network none -v /opt/neonfx-research:/work -w /work neonfx-research python cot.py --selftest
docker run --rm --network none -v /opt/neonfx-research:/work -w /work neonfx-research python cot.py cot icm/daily icm/spreads.json icm_raw/meta.csv daily rates

# the lab's best rules on older years: bundle labcheck.ts in the repository (vite, ssr build, noExternal: true), then
# only with files that end before T: the weekly download keeps adding to the bot's own data/history
node labcheck.mjs check labcheck_rules.json <the lab's former price files>
node labcheck.mjs run labcheck_rules.json icm/hourly labcheck_out
docker run --rm --network none -v /opt/neonfx-research:/work -w /work neonfx-research python labcheck.py labcheck_rules.json labcheck_out icm/spreads.json rates
```
