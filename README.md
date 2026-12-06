# NEONFX — forex paper-trading terminal

A neon trading cockpit for practising forex: a live simulated price feed for 16 pairs,
pro-style charting, an order ticket that sizes every trade from your risk, a risk guard
that stops you blowing up, a backtester that also runs on real broker data, and
performance analytics.

> **Read this first.** This is a *paper-trading* terminal. Prices come from a market
> simulator, not a broker, and no real orders are sent anywhere. No software can guarantee
> profits: most retail FX accounts lose money. What this terminal does is make the habits
> that keep traders alive (fixed-fraction risk, stops on every trade, a daily loss limit,
> testing ideas on real data before risking money) the default path.

## Run it

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # unit tests
npm run bot        # the headless 24/7 bot (see below)
npm run build      # production build in dist/
npm run build:single   # one self-contained HTML file in dist-single/
```

Requires Node 20+. No runtime dependencies; everything is TypeScript + Canvas.

## What's in the terminal

| Area | What it does |
| --- | --- |
| **Market watch** | 16 majors and crosses with bid/ask in dealing-board format (big figure, pips, pipette), live spread and day change. Click a row to chart and trade it. |
| **Chart** | Candles, Heikin-Ashi or line. M1–D1. EMA 20/50/200, Bollinger Bands, tick volume, and an RSI / MACD / Stochastic pane. Your positions, stops, targets, pending orders and alerts are drawn as lines. Drag to pan, wheel to zoom, double-click for live. Hovering BUY/SELL previews the planned entry, stop and target on the chart. |
| **Order ticket** | Market, limit and stop orders. Size by **risk %** (lots calculated from the stop distance, incl. commission) or by lots. Stop from 1.5 × ATR in one click, target as 1R/2R/3R, trailing stops. Live preview of pip value, margin, money at risk, reward and reward:risk before you click. Optional confirmation step (on by default). |
| **Risk guard** | Requires a stop on every trade, caps risk per trade (default 2%), limits open positions, and locks trading for the rest of the day after a daily loss limit (default 5%), optionally closing everything. |
| **Positions / orders / history** | Live P/L in money and pips, break-even, close half, reverse, edit SL/TP/trailing, close all / winners / losers. History records R-multiples, max favourable/adverse excursion and the close reason. Copy history as CSV. |
| **Performance** | Net P/L, win rate, profit factor, expectancy, average R, payoff ratio, max drawdown, streaks, SQN, balance curve, per-pair breakdown. |
| **Backtester** | EMA crossover, RSI mean reversion, Bollinger breakout and reversion, MACD cross, Donchian breakout, momentum burst and session range breakout, with ATR stops/targets, risk-based sizing, trend filter, spread and commission. No look-ahead: signals on a bar's close fill at the next bar's open, and a bar that touches both stop and target counts as a loss. Trades are marked on the chart. |
| **Real data import** | Load OHLC CSV exports from MetaTrader 4/5, Dukascopy, HistData or TradingView (or any `time,open,high,low,close` file) and backtest on real history. |
| **Technical pulse & scanner** | A 17-indicator consensus gauge (10 moving averages + RSI, Stochastic, MACD, CCI, ADX, Williams %R, Momentum) for the chart, and a heat grid of every pair on M15/H1/H4/D1. It describes the chart; it is not a forecast. |
| **Sessions, strength, correlation** | Sydney/Tokyo/London/New York sessions from the real time-zone database (DST-correct), with overlaps; a currency-strength meter; a correlation heatmap so you can see when two trades are really one bet. |
| **Alerts** | Price alerts with sound, drawn on the chart. |
| **Trades & explanations** | Every trade per day. Click one to see it on the chart (entry, exit, target and stop zones, the signal candle, the strategy's own indicator) and read in plain language why it was taken and how it ended. |
| **Autopilot & lab** | Automated trading of the strategies a non-stop genetic search finds, with probation, promotion, benching and lessons learned from losing trades. See below. |
| **Command line** | `buy eurusd 1% sl 20 tp 40`, `sell limit gbpjpy 0.5 @187.20 sl 30`, `close losers`, `be all`, `chart usdjpy h4`, `alert eurusd > 1.0850`, `auto on`, `lab on`, `help`. |

### Keyboard

`Shift+B` buy · `Shift+S` sell (uses the ticket) · `1`–`6` timeframe · `[` `]` previous/next pair ·
`/` command line · `Esc` cancel a pending confirmation.

## Autopilot, strategy lab and learning

The **Autopilot** tab (or `auto on` / `lab on` on the command line) automates everything:

* **Strategy lab**: a genetic search that keeps generating, mutating and crossing strategy
  "genomes" (strategy type and parameters, ATR stop/target, trend filter, allowed sessions,
  volatility filter). Each one is backtested on every pair and judged in R (profit per unit
  of risk) with walk-forward validation: it evolves on the first 60% of history and is scored
  on the weakest of that part and the next 20%. The last 20% (the holdout, shown as the **extra
  check**) is no part of the score, but it does help to choose: it decides which rules are
  called "robust", and those rank above the others, are chosen first and breed the next ones.
  So it is **no independent evidence**. The lab also shows a **luck bar**: the t-value that the
  best of all rules tried so far would reach without any edge (√(2·ln tries)). Ranking uses a cautious
  SQN: every sample is scored as if its next trade were a full loss, more trades count as more
  evidence (up to 400), and a strategy needs at least 40 validation trades to be ranked at
  all. Without that, a handful of trades that never lost scores absurdly high and the search
  drifts to "wide stop, tiny target" rules whose rare big loss is simply not in the sample
  yet. On 2.8 years of real hourly data, strategies picked this way traded about ten times as
  often and lost far less on the holdout than those picked on the plain SQN (but they
  still did not show a profit there: see the honest limits below). "Robust" also requires
  profits out-of-sample on at least 60% of the pairs, so one lucky trend can't carry a rule.
  The leaderboard keeps one entry per signal rule (near-copies count as one) and re-tests
  entries as new data arrives or a score setting (such as the commission) changes.
* **Autopilot**: trades the best strategies on the paper account. *Explore* deploys
  validated strategies (those that also passed the holdout first); *Strict* deploys only
  strategies that passed the holdout. Every strategy starts on
  **probation** at 0.25% risk, is **promoted** to full risk after 15+ live trades with a
  positive average, all with the costs of now, scaled by its live results, and is **benched** for good after a
  significantly negative record, 7 losses in a row or a 10R drawdown. An active strategy whose
  live results fall clearly below its historical promise is **demoted** back to probation.
  Near-identical strategies are never deployed together, and one strategy family gets at most
  a third of the slots (minimum two), because strategies of one family tend to trade the same
  moves. A stronger candidate
  can replace an untested probation strategy that has no open position (at most every 10
  minutes). Both are judged on the same prices and with the same score settings: the lab keeps
  a score of now for every strategy that trades, and each strategy remembers what its score was
  made with. Without a score made with the same there is no swap. A missing score is never
  taken for a bad one: a strategy with too few validation trades for a score stays. The same
  measure over those few trades would be no fair comparison, because it is cautious: fewer
  trades alone make it lower. The candidate has to score higher by at least
  0.10 plus a quarter of the size of that strategy's score, whether that score is above, at or
  below zero; a candidate that scores lower or the same never gets in. A swap is one move: the
  strategy leaves only when that candidate takes its place. A candidate that could not be
  deployed there (it is the same bet as another strategy that trades, or its family is full)
  replaces nothing, and the next candidate is looked at. A strategy that comes back later keeps
  its earlier paper trades. What history promised, what a backtest says now and what the paper
  trades show are kept apart. After a change of costs or other score settings, only new paper
  trades count for a promotion or a demotion. After a change of those or of the prices, a
  strategy is only demoted when its paper results are clearly below both its promise and what a
  real score says on the prices and settings of now. Without that score it stays as it is. The
  limits on bad paper results never depend on a promise, and count every paper trade. The bot opens a trade only in the
  first quarter of the new bar, as the backtest does at its start. Portfolio limits:
  max open positions, max positions per currency, no opposite positions on one pair, and the
  risk guard still applies.
* **Learning from mistakes**: every autopilot trade is journaled with its context (session,
  volatility, trend alignment, spread). When losses cluster in one condition, the learner
  proposes a lesson ("avoid the Asia session"), tests it against history, and adopts it only
  if history agrees. Lessons expire after 21 days and must prove themselves again. A lesson is
  only in force while history confirms it on the prices and costs of now. When these have
  changed, it is checked again. Until then it still blocks trades as a precaution, for a day at
  most, also over restarts. The log and the dashboard say so, and such a trade counts as
  skipped and not as a lesson that was applied. It goes when history disagrees, can't tell, or
  could not be asked in time, for instance while the lab is off. Lessons about the spread go by
  paper trades alone, because history has no spreads.

**Honest limits.** Testing thousands of variants always produces some that look great by
luck. On simulated prices there is no real edge, so the live record will bench them: that is
the learning loop working. The backtester charges spread, commission and stop slippage
(0.2×ATR, calibrated so that random strategies on random prices break even before costs),
but history is never a guarantee. For research that means something, import real broker
history (Backtest tab, or `data/history/` for the bot) and still let strategies prove
themselves on paper first.

## 24/7 draaien (Nederlands)

De browserversie handelt alleen zolang het tabblad open staat. Voor echt 24/7 draai je de
**headless bot** op een computer die altijd aan staat (VPS, thuisserver, Raspberry Pi). De bot
draait dezelfde papieren rekening, autopilot en strategie-lab op de koersen van een demo-account
(zie *Echte koersen* hieronder), slaat alles op in `data/` en gaat na een herstart verder waar hij
was. **Zonder ingestelde broker staat de bot op pauze.**

```bash
npm install
npm run bot                 # bouwen en starten
# of met Docker, start automatisch opnieuw na een crash of reboot:
npm run bot:docker          # = npm run bot:build && docker compose up -d --build

# uitproberen zonder broker, op nagemaakte koersen en met een eigen datamap:
NEONFX_SIMULATOR=on NEONFX_DATA=./data/oefenen npm run bot
```

* **Na een crash of harde stop** wacht de nieuwe start 20 seconden voordat hij de datamap
  overneemt (zie *Eén bot per datamap* hieronder). Na een gewone stop begint hij meteen. Start
  nooit twee bots op dezelfde datamap: de tweede doet dan niets.

* **De simulator is alleen om dingen uit te proberen** en werkt pas met `NEONFX_SIMULATOR=on`
  (of `1`, `true`, `yes`; al het andere telt als nee). Hij wordt nooit gebruikt als er een broker
  hoort te zijn. Daarvoor is één ingevuld gegeven van OANDA of cTrader al genoeg, of een
  `ctrader-tokens.json` in de datamap. Gebruik voor de simulator een eigen datamap, want trades op
  nagemaakte koersen komen in dezelfde rekening terecht. Staat de simulator aan, dan meldt de bot
  dat bij elke start.
* Statuspagina: http://127.0.0.1:8787/ (JSON op `/status`). Alleen-lezen, en standaard
  alleen bereikbaar op die machine. Gebruik een VPN of SSH-tunnel om hem van buitenaf te
  bekijken; zet de poort niet open naar internet.
* Met de simulator aan wordt de gesimuleerde markt (koershistorie en prijzen) elk uur en bij
  afsluiten opgeslagen in `data/neonfx-market.json.gz`. Na een herstart simuleert de bot de tijd dat hij uit stond,
  inclusief stops en targets, zodat alles doorloopt.
* Echte data: zet CSV-exports (MetaTrader, Dukascopy, HistData, TradingView) in
  `data/history/`. Heeft de bot geen historie van cTrader, dan zoekt het lab op die bestanden.
  Een bestand dat niet kan kloppen (onmogelijke koersen, een gat van meer dan vijf dagen, meer
  dan 10% ontbrekende candles), een tweede bestand van hetzelfde paar of candles die langer zijn
  dan die van het lab worden overgeslagen. Het logboek zegt waarom.
* Logboek: `data/neonfx.log`. Toestand: `data/neonfx-state.json`, elke 30 seconden en direct na
  elke trade opgeslagen. Er staat een goede kopie naast (`neonfx-state.good.json`, hooguit een
  uur oud zolang opslaan lukt).
* **Herstel:** bij elke start vergelijkt de bot het hoofdbestand, de goede kopie en complete
  opslagen die alleen hun naam nog niet hadden (`….tmp`, bijvoorbeeld na een stroomstoring). Elke
  botstart gebruikt daarvoor een eigen naam, zoals `neonfx-state.json.0123456789abcdef.tmp`. Hij
  gebruikt alleen een bestand dat aantoonbaar **alles** uit de andere bevat: niet alleen de
  rekening, maar ook de strategieën, lessen, gebankte regels, ranglijst en al het andere.
  Elke opslag krijgt daarom een volgnummer. Een bestand onthoudt ook met welke eerdere opslagen
  de bot verder is gegaan (`line`). Zo is zonder klok te zien of het ene bestand uit het andere is
  ontstaan. Daarnaast moeten alle trades, posities en orders overeenkomen en moet het saldo
  daarbij kloppen. Een tijdstip bewijst niets, ook niet als het in het bestand staat.
  Aan het eind staat een controlegetal (`sum`). Klopt dat niet, dan is het bestand buiten de bot
  om gewijzigd of beschadigd en gebruikt de bot het nooit. Meestal gaat hij gewoon verder met het
  hoofdbestand. Bestanden zonder volgnummers, van een oudere versie, blijven bruikbaar. Naast een
  ander bestand moeten ze dan gelijk zijn, of alleen een latere rekening hebben.
  Is een ander bestand nieuwer, of is het hoofdbestand weg of beschadigd, dan bewaart hij eerst
  alle bestanden precies zoals ze waren (`….original-….json`, of `….unreadable-….json` als ze
  onbruikbaar zijn). Daarna gaat hij verder met het nieuwste bestand. Hij meldt dat in het
  logboek, als bericht en bij de controle *Opgeslagen status*. De kopie wordt daarna pas
  vervangen als de herstelde toestand is opgeslagen en teruggelezen, en niet binnen een uur.
  Alleen na een herstart met een goed hoofdbestand kan dat eerder.
* **Niet duidelijk wat klopt?** Dan wacht de bot op jou (HOLD). Dat gebeurt bijvoorbeeld als:
  * de rekening gelijk is, maar de strategieën, lessen of ranglijst verschillen en niet te
    bewijzen is welk bestand het nieuwste is;
  * twee botstarts vanaf dezelfde opslag elk hun eigen kant op zijn gegaan;
  * een bestand niet te lezen is;
  * een beschadigd of gewijzigd bestand nog een geldige rekening bevat en er geen goed bestand
    met een latere rekening is. Dan begint de bot dus ook geen nieuwe rekening;
  * er geen bruikbaar bestand is, maar het hoofdbestand, de kopie of een bewaarde toestand
    beschadigd is. Welke rekening daarin stond, is dan niet te zeggen, dus ook dan begint de bot
    geen nieuwe rekening. Alleen een schrijfactie die werd afgebroken voordat ze ooit de naam van
    een toestand kreeg (`….tmp`), zegt niets over een rekening.

  In HOLD gebruikt de bot geen koersen. Hij handelt niet, stuurt geen orders, accepteert geen
  wijzigingen uit de terminal en overschrijft geen opgeslagen toestand. Begint HOLD bij het
  starten, dan maakt hij ook geen verbinding met de broker. Hij bewaart wel een kopie van elk
  bestand dat hij kan lezen. In het bericht en bij *Opgeslagen status* staan de tijd en de
  belangrijkste cijfers van elk bruikbaar bestand, en wat er verschilt. Stop de bot, verplaats elk
  bestand dat niet gebruikt moet worden naar een andere map en start hem opnieuw. Is een bestand
  niet te lezen, dan kun je ook eerst dat probleem oplossen.
* **Een nieuwe rekening** begint alleen als er geen toestand is: geen bruikbaar bestand en geen
  beschadigd hoofdbestand, kopie of bewaarde toestand. Staan er nog eerder bewaarde bestanden, dan
  meldt de bot welke.
* **Na een crash** (een fout die niets opving) slaat de bot zijn geheugen niet op over de
  bewaarde toestand: dat geheugen kan half gewijzigd zijn. Hij bewaart het ernaast als
  `neonfx-state.crash-….json`, dat geen start leest, en de volgende start gaat verder met de
  laatste opslag. Trades worden direct na het gebeuren opgeslagen; wat sindsdien alleen in het
  geheugen stond (zoals labcijfers), staat in dat bestand. Vanaf de crash wordt niets uit het
  geheugen meer opgeslagen, langs geen enkele weg: ook de gesimuleerde markt niet, en ook geen
  opslag die nog moest gebeuren of nog bevestigd moest worden. Een nieuw tokenpaar van cTrader
  wordt alleen weggeschreven als vaststaat dat deze bot de map bezit. Dat geldt voor elke fout, ook als
  er geen echte fout maar `null`, een tekst of een getal wordt gegooid: de bot zet eerst vast dat
  hij gecrasht is, en elke stap daarna (logregel, kopie apart, map teruggeven, bericht) loopt los
  van de andere. Mislukt er een, dan gaan de rest en het stoppen met exitcode 1 gewoon door.
  Wat de bot over zo'n fout zegt, is begrensd (een stack tot 8.000 tekens, de rest tot 1.000) en
  bevat geen geheimen: zijn eigen tokens, webhook-adressen en het terminaltoken worden overal
  vervangen door `[redacted]`, net als wat op een geheim lijkt (`token=…`, `Authorization: Bearer
  …`, een veld `password`). Van een gegooid object krijgt het bericht aan de eigenaar, dat via
  Telegram, Discord, Slack, ntfy of een webhook gaat, nooit de inhoud: alleen dát het een object was.
  Lukt het maskeren niet, dan zegt de bot niets over de fout. Een naam telt in een tekst precies
  zoals in een veld (ook `auth=`, `session:`, `"webhook":`, `pin=`, `key:`, `otp=`, `jwt=` en `sig:`,
  met elke schrijfwijze). Ook een fout die de start zelf stopt, wordt zo beschreven: ook als die komt
  terwijl de start nog op een broker wacht. De bot stopt dan met exitcode 1 en slaat niets op.
  Staat een waarde op een regel onder haar naam (`token:` en daaronder de waarde), dan wordt die
  regel gemaskeerd. Van een lange tekst bekijkt de bot alleen het begin. Het laatste stuk dat hij
  bekeek, zegt hij niet: een geheim dat daar doormidden is geknipt, komt er dus niet half in.
  Tussen een naam, het scheidingsteken en de waarde mag elke witruimte staan, ook een harde spatie.
  Elke geheime naam in een tekst wordt bekeken waar hij staat, ook binnen een waarde die al
  gemaskeerd is: wat de ene naam maskeert, verbergt dus nooit de waarde van een andere.
  Eindigt een gemaskeerde waarde op het woord `Bearer` of `Basic`, dan wordt de credential erna ook
  gemaskeerd, ook als die op de volgende regel staat. Na `:` loopt een Bearer- of Basic-waarde, net
  als elke andere waarde, door tot het eind van haar deel. Een tekst waarvan de regels niet op `\n`
  eindigen (alleen een carriage return, U+2028 of U+2029), wordt nog steeds in één keer gelezen.
* **Een bestand met de hand aanpassen:** stop de bot, pas het bestand aan en haal de velden `line`
  en `sum` weg. Verplaats daarna alle andere bestanden `neonfx-state*` naar een andere map. Doe je
  dat laatste niet, dan weet de bot niet welk bestand klopt en wacht hij op jou.
* **Terug naar een oudere versie van de bot en daarna weer vooruit:** een oudere versie schrijft
  geen volgnummers. Verplaats daarom, voordat je weer vooruitgaat, alle bestanden `neonfx-state*`
  behalve `neonfx-state.json` naar een andere map. Anders wacht de bot op jou. Bij de eerste
  update vanaf een versie zonder volgnummers en zonder kopie hoef je niets te doen als er alleen
  een `neonfx-state.json` staat. Staat er ook nog een complete `neonfx-state.json.tmp` met andere
  inhoud, bijvoorbeeld na een oude harde stop, dan kan de bot bij de eerste start op jou wachten.
* **Bewust opnieuw beginnen of een oudere back-up terugzetten:** stop de bot en verplaats alle
  bestanden `neonfx-state*` naar een andere map. Zet daarna, als je een back-up wilt gebruiken,
  alleen die terug als `neonfx-state.json`. Vervang je alleen het hoofdbestand, dan kan de bot de
  nieuwere kopie gebruiken of op jou wachten.
* **Eén bot per datamap.** Nog voordat de bot iets leest of schrijft, neemt hij de datamap in
  gebruik met een slotbestand (`neonfx-state.lock-1`, `-2`, enzovoort). Zo'n bestand wordt alleen
  gemaakt als dat nummer nog niet bestaat, dus van twee bots die tegelijk starten krijgt er één de
  map. Een draaiende bot raakt zijn slot elke seconde aan, ook in HOLD, maar alleen zolang hij
  aantoonbaar eigenaar is, en alleen het bestand dat hij zelf maakte. Kan hij dat even niet nagaan
  (de map antwoordt niet), dan slaat hij een slag over.
  * **Een tweede bot** die ziet dat het nieuwste slot verandert, doet niets: geen koersen, geen
    broker, geen trades, geen opslag en geen bestanden, ook geen regels in het logboek en geen
    terminaltoken. Hij staat op pauze met de melding dat een andere NEONFX-bot de map gebruikt.
    Stop een van beide en start deze pas opnieuw als de andere gestopt is.
  * **Kan een nieuwe bot het nieuwste slot niet bekijken** (een leesfout, geen rechten), dan telt
    dat niet als "weg": alleen een slot dat er niet is, is weg. Hij doet dan niets en zegt waarom;
    de bot die de map heeft, gaat gewoon door. Hetzelfde geldt als de map zelf bij de start niet te
    lezen is: de bot neemt geen slot, schrijft niets (ook geen logregel) en staat op pauze tot hij
    opnieuw gestart wordt.
  * **Het logboek** (`neonfx.log`) schrijft en roteert alleen de bot die op dat moment aantoonbaar
    eigenaar is; dat wordt bij elke regel opnieuw nagegaan. Voor die tijd bij de start, en zolang
    hij het eigendom niet kan nagaan, schrijft de bot alleen naar zijn eigen uitvoer (in Docker:
    `docker logs`). Ook een fout die de start stopt, staat daar en niet in het logboek.
  * **De map `data/history/`** maakt alleen de bot die de datamap aantoonbaar gebruikt, en alleen
    in zijn claim: direct na zijn eigen slot, met vlak ervoor en vlak erna nog een blik. Een slot dat
    net gemaakt is, mag 20 s lang door geen andere bot worden overgenomen. Nergens anders, ook niet
    tijdens het draaien, maakt de bot hem nog. Elke bot die de map overneemt, maakt hem dus meteen
    in zijn eigen claim; een oude bot die te laat is, vindt hem er al en verandert niets. Alleen als
    de blik direct na het maken bewijst dat de map nog van hem is, gaat de claim door. Is de map dan
    van een ander, of kan hij dat niet nagaan, dan stopt de bot: hij verwijdert geen oude sloten,
    start geen hartslag en geen broker, geeft niets terug, schrijft niets en verwijdert ook niets wat
    hij maakte. Hij staat op pauze tot hij opnieuw gestart wordt. Een andere of geweigerde bot maakt of verandert daar niets. Vóór de claim maakt de bot
    alleen de datamap zelf, en alleen als die nog niet bestaat. Is `history` er niet of niet te
    lezen, dan zegt de bot dat; het lab werkt dan zonder eigen koersbestanden.
  * **Een slot telt alleen voor de run die het maakte.** Wordt een slot met de hand verwijderd en
    maakt een andere bot een nieuw slot met hetzelfde nummer, dan ziet de eerste bot dat het niet
    van hem is: hij gaat in HOLD, schrijft nergens overheen en raakt het slot van de ander niet aan.
  * **Stopt een bot netjes**, dan geeft hij de map vrij en start de volgende meteen. Het slot
    houdt zijn naam: de bot zet erin dat het is teruggegeven (`"given"`). Dat doet hij alleen in
    het bestand dat hij zelf maakte, gecontroleerd via het geopende bestand, dus een slot van een
    andere bot raakt hij nooit aan, hernoemt of verwijdert hij nooit. Kan hij bij het stoppen niet
    nagaan of de map nog van hem is, dan geeft hij niets terug; de volgende bot wacht dan tot het
    slot 20 seconden stilstaat. Een slot met `.given` in de naam (van een eerdere versie) telt
    ook als teruggegeven.
  * **Na een crash, harde stop of stroomstoring** staat het slot stil. De volgende bot wacht dan
    20 seconden, neemt het volgende nummer, meldt dat en vergelijkt de bestanden zoals na een
    stroomstoring.
  * **Vóór elke handelsronde, vóór elke opslag en vlak voordat hij een bestand vervangt, kijkt een
    bot of zijn slot nog het nieuwste is.** Was hij bevroren (een gepauzeerde container, een
    computer in slaap) en heeft een andere bot het intussen overgenomen, dan schrijft hij nergens
    overheen. Hij gaat in HOLD met de melding dat een andere NEONFX-bot de map heeft overgenomen,
    en bewaart wat hij nog niet had opgeslagen onder een eigen naam. Stop die bot dan. Zijn slot
    laat hij staan: de map is niet meer van hem.
  * **Kan een bot even niet nagaan of de map nog van hem is** (de datamap antwoordt niet), dan
    telt dat nooit als ja. Hij handelt niet, voert geen handelingen uit de terminal uit en slaat
    niets op. Een opslag die op dat moment al was weggeschreven, telt nog niet als opgeslagen.
    Antwoordt de map weer en is hij nog eigenaar, dan gaat hij verder. Staat er dan precies wat hij
    schreef, dan telt die opslag alsnog; staat er iets anders, dan gaat hij in HOLD. Hetzelfde
    geldt als alleen het teruglezen direct na het wegschrijven mislukte. Een opslag die alleen
    mislukte omdat het eigendom niet te controleren was, haalt de bot in zodra dat weer kan, en
    niet pas bij de volgende ronde van 30 seconden. Tot die opslag gelukt is, blijft de melding
    staan: de status zegt dan niet dat de toestand is opgeslagen. Hetzelfde geldt als het
    toestandsbestand verdwijnt terwijl de bot draait: hij schrijft het direct opnieuw. Een
    cTrader-sessie sluit hij in die tijd direct: hij stuurt cTrader niets meer, vraagt geen nieuwe
    tokens en maakt zelf geen nieuwe verbinding, ook niet via een vernieuwing, herverbinding of
    lading van koershistorie die al gepland was. Vóór elk bericht aan cTrader kijkt hij opnieuw of
    de map van hem is. Antwoordt de map weer en is hij nog eigenaar, dan maakt hij een nieuwe
    sessie: een nieuwe verbinding waarop alles opnieuw wordt gevraagd. De oude neemt hij nooit
    weer op. Een tokenpaar dat net vóór de twijfel binnenkwam, wacht in het geheugen en schrijft
    hij weg voordat die nieuwe sessie begint. Is de map
    intussen overgenomen, dan gaat hij ook in HOLD. Na tien controles zonder antwoord gaat hij
    eveneens in HOLD. Dat is meestal iets minder dan tien seconden: elke ronde en elk verzoek uit
    de terminal telt als controle.
  * Procesnummers en klokken spelen hierbij geen rol. Verwijder geen slotbestand terwijl een bot
    draait: die gaat dan in HOLD.
* **Wat HOLD betekent.** De bot staat op pauze tot jij hem opnieuw start, en doet dan niets met de
  rekening:
  * geen koersen (ook de simulator niet), dus geen nieuwe trades, en geen stops, targets of
    wachtende orders die worden uitgevoerd;
  * geen beslissingen van de autopilot en geen handelingen uit de terminal: die worden geweigerd,
    met de reden;
  * niets opgeslagen en niets overschreven. Alleen zijn eigen laatste toestand bewaart hij één
    keer onder een nieuwe naam (`neonfx-state.unsaved-….json`) als die nog nergens staat. Ook de
    nagemaakte markt van de simulator wordt dan niet opgeslagen.

  De statuspagina en de terminal blijven te bekijken, maar de getoonde rekening kan de verkeerde
  zijn. Het lab mag in het geheugen doorrekenen; niets daarvan wordt bewaard of gebruikt. Begon de
  HOLD terwijl de bot al met een broker verbonden was, dan sluit hij die verbinding direct, net
  als bij een start in HOLD. Hij vraagt dan ook geen nieuwe cTrader-tokens meer, en het
  tokenbestand schrijft hij nooit meer als een andere bot de map heeft overgenomen. De bot gaat in
  HOLD als het niet duidelijk is welke bewaarde toestand klopt, als iets anders zijn bestanden
  heeft gewijzigd, als de datamap of een bestand tien controles lang niet te lezen is, en als een
  andere bot de datamap gebruikt of heeft overgenomen.
* **Vervang deze bestanden alleen als de bot gestopt is.** Schrijft er toch iets anders in, dan
  beschermt de bot **alle** bestanden waar een toestand in kan staan:
  het hoofdbestand, de kopie, de `.tmp`-bestanden van beide (ook van een andere bot of oudere
  versie) en `unsaved`-bestanden. Elke seconde, vóór elke opslag en vlak voordat hij een bestand
  vervangt, vergelijkt hij ze byte voor byte met wat hij zelf heeft gelezen of geschreven.
  * **Staat er iets anders, dan gaat hij in HOLD**, ook als hij al handelde. Hij schrijft er niet
    overheen en bewaart het eerst precies zoals het is. Dat geldt ook voor een bestand dat nog
    onbruikbaar is, want misschien wordt het nog geschreven. Staat zijn eigen laatste toestand nog
    niet in het hoofdbestand of de kopie, dan bewaart hij die als `neonfx-state.unsaved-….json`.
    Bij de volgende start telt dat bestand mee, dus een herstart kiest niet stilletjes. Dit is ook
    de tweede verdediging als het slot ooit niet werkt: twee bots stoppen dan allebei.
  * **Alleen een eerdere toestand van deze bot zelf is geen probleem**, behalve in het
    hoofdbestand. Als aantoonbaar alles daaruit in zijn eigen toestand zit, bewaart hij het bestand
    en gaat hij verder.
  * **Is een bestand even niet te lezen**, dan schrijft de bot er niet overheen. Lukt lezen tien
    controles na elkaar niet (ongeveer tien seconden), dan gaat hij ook in HOLD.
  * Wat bij een start al volledig in de gebruikte toestand zat, krijgt na de eerste geslaagde
    opslag de naam waaronder het bewaard blijft. De bot verwijdert zulke bestanden niet.
  * Kan de kopie niet worden vernieuwd, dan meldt de bot dat in het logboek, als bericht en bij
    *Opgeslagen status*.
* De statuspagina toont ook een equity-grafiek (één punt per uur) en de **controles**: papieren
  rekening, broker, koersen, historie, lab, autopilot, risico en opslag. Een controle is alleen
  groen als echt is vastgesteld dat het klopt; wat niet bekend is, is grijs.
* Net als de echte markt ligt de bot stil van vrijdag 17:00 tot zondag 17:00 New Yorkse tijd.
* Meldingen in het Nederlands: `NEONFX_LANG=nl`.

### De terminal bij de bot (één rekening)

De bot serveert de terminal zelf op `http://127.0.0.1:8787/` (alleen op de machine van de bot).
Die terminal is meteen verbonden, zonder adres of token: hij toont de koersen en **de rekening van
de bot**. Posities, historie en prestaties zijn die van de bot, en wat je zelf via het orderticket
doet gaat naar dezelfde rekening. Draait de bot op een server, open de pagina dan via een
SSH-tunnel: `ssh -N -L 8787:127.0.0.1:8787 root@<server>` en ga naar http://localhost:8787.

* **Trades**: alle trades per dag. Klik op een trade: de grafiek springt ernaartoe (instap, uitstap,
  winstdoel en stop-loss, de signaalkaars en de indicator van de strategie zelf) en het paneel
  *Waarom deze trade?* legt in gewone taal uit welke strategie het was, welke meetwaarden het
  signaal gaven, wat het plan was en hoe het afliep. De bot legt die meetwaarden vast bij elke
  instap (`/api/notes`).
* **Autopilot 24/7**: de strategieën, lessen en het lab van de bot. Automatisch handelen staat
  vast aan (`NEONFX_AUTO_LOCK=on`, standaard); zet het op `off` om het vanuit de terminal te kunnen
  schakelen.
* De **?**-knop rechtsboven toont wat waar staat.
* De API (`/api/...`) werkt alleen met het token uit `data/neonfx-token.txt`; pagina's worden
  alleen aan lokale hostnamen geserveerd. Zet de poort niet open naar internet. Alleen de bot die
  de datamap gebruikt, maakt dat token (in één keer). Een bestaand tokenbestand overschrijft hij
  nooit. Een bestand zonder bruikbaar token zet hij eerst opzij (`neonfx-token.txt.unusable-….`,
  dat blijft bewaard); alleen als dat precies het bestand was dat hij bekeek, krijgt het nieuwe
  token de naam. Heeft intussen een andere bot een token gemaakt, dan gebruikt hij dat. Een token
  dat niet te lezen is, vervangt hij nooit. Voert de bot een verzoek niet uit (in HOLD, of
  zolang hij niet kan nagaan of de map van hem is), dan antwoordt hij met HTTP 409 en de reden.
* De losse terminal (`npm run dev`) blijft een eigen oefenrekening in de browser; via het tabblad
  **24/7-bot** kan die ook met adres en token naar een bot kijken.

### Echte koersen via OANDA (demo-account)

Maak een gratis **practice**-account bij OANDA, genereer een API-token (Manage API Access) en zet:

```
NEONFX_OANDA_TOKEN=<je practice-token>
NEONFX_OANDA_ACCOUNT=<optioneel, anders de eerste rekening>
```

* Met alleen het token draait de bot op **echte koersen** (elke seconde) en echte koershistorie
  (~5000 uur-candles per paar). Het lab onderzoekt dan echte data en de papieren rekening handelt
  op echte prijzen.
* **OANDA geeft alleen koersen.** De bot stuurt er nooit een order, sluiting of stopwijziging
  heen, ook niet naar een demo-account. De code die dat kon, is verwijderd, dus geen instelling
  kan het aanzetten. `NEONFX_OANDA_TRADE` en `NEONFX_OANDA_MAX_UNITS` doen niets meer. Staat
  `NEONFX_OANDA_TRADE` aan, dan zegt de bot bij elke start dat hij het negeert.
* Heeft een oudere versie ooit trades gekopieerd, dan kunnen die op je demo-account nog openstaan.
  De bot doet er niets mee, bewaart de koppelingen en herinnert je er bij elke start aan.
  Controleer die trades zelf bij OANDA.
* Alleen de demo-server (`api-fxpractice.oanda.com`) is toegestaan. Echte-geld-rekeningen worden
  bewust geweigerd. Werkt OANDA niet (verkeerd token, geen verbinding), dan **pauzeert** de bot:
  zie *Als de broker niet bereikbaar is*.
* Getest tegen een nagebootste OANDA-API volgens de officiële v20-documentatie, niet met een echte
  OANDA-rekening.

### Echte koersen via cTrader (demo-account)

Werkt met een cTrader-demo-account bij een broker (bijvoorbeeld Pepperstone of IC Markets) en een
app op https://openapi.ctrader.com (Applications → Add new app; Spotware keurt die eerst goed):

```
NEONFX_CTRADER_CLIENT_ID=<client id van je app>
NEONFX_CTRADER_CLIENT_SECRET=<client secret>
NEONFX_CTRADER_ACCESS_TOKEN=<access token uit de Sandbox/Playground>
NEONFX_CTRADER_REFRESH_TOKEN=<refresh token>
NEONFX_CTRADER_ACCOUNT=<rekeningnummer, optioneel: anders het eerste demo-account>
```

* De bot gebruikt dan de echte koersen, spreads en koershistorie van de broker. Hij blijft op zijn
  eigen papieren rekening handelen; er gaan geen orders naar de broker.
* Alleen demo-accounts en de demo-server: live-rekeningen worden geweigerd, en ook een rekening
  waarvan cTrader niet zegt of ze demo of live is (`isLive` ontbreekt). De bot controleert ook dat
  cTrader de rekening autoriseert die hij vroeg, en geen andere. De bot maakt alleen
  verbinding met `demo.ctraderapi.com` (of, voor tests, met een adres op dezelfde computer). Elk
  ander adres in `NEONFX_CTRADER_URL` wordt geweigerd, ook een live-server met een naam die NEONFX
  niet kent. De bot staat dan op pauze en zegt waarom.
* Het lab zoekt dan op de koersgeschiedenis van de broker zelf: de bot haalt op de achtergrond
  ongeveer drie jaar uurdata op (en ververst die elke dag). Tot dat klaar is, of als het mislukt,
  zoekt het lab tijdelijk op de CSV's in `data/history/`. Op die tijdelijke koersen kiest de bot
  geen nieuwe strategieën, bewaart hij geen ranglijst, toont hij geen beste regels en beoordeelt
  hij geen lessen. Mislukt het ophalen of klopt de historie niet, dan probeert hij het na een
  kwartier opnieuw en daarna steeds iets later (tot vier uur).
* Een score geldt alleen voor de koersen en de instellingen waarmee hij is berekend. Het lab
  herkent die aan de bron, het aantal candles, de laatste afgesloten candle en een controlecode
  (SHA-256) over alles waar een score van afhangt: elke koers, de kosten per paar, de
  omrekenkoers naar dollars, de naam van de berekening en alle score-instellingen. Dat zijn
  onder meer de commissie, de stop-slippage, de inzet en de hefboom van de backtest, de
  verdeling in oefen- en controledeel en de drempels (zie `scoreSettings.ts`). Zodra iets
  daarvan verandert (ook als het aantal candles gelijk blijft), vervallen alle scores en test
  het lab eerst de ranglijst en de ouders opnieuw. Dat gebeurt ook na elke herstart en als je in
  de terminal de commissie wijzigt. Het logboek meldt dit met `LAB researching ...`,
  `LAB commission changed ...` en `LAB re-test done ...`.
* De omrekenkoers naar dollars (voor paren zonder dollar, zoals EUR/JPY) komt uit de koersen
  zelf: de slotkoers van de laatste candle. Dezelfde koersen geven daardoor altijd dezelfde
  scores. Het blijft één vaste koers voor de hele historie.
* Tokens verlopen na ongeveer 30 dagen; de bot ververst ze zelf en bewaart ze in
  `data/ctrader-tokens.json`. Dat bestand hoort, net als de toestand, bij de bot die de datamap
  gebruikt: alleen die schrijft het, en alleen die gebruikt een cTrader-sessie. Kan een bot even
  niet nagaan of de map nog van hem is, dan sluit hij zijn sessie en vraagt hij geen nieuw paar;
  een paar dat al onderweg was, wacht in het geheugen tot hij weer weet dat de map van hem is.
  Een bot die de map kwijt is, gebruikt cTrader niet meer en schrijft het bestand nooit; weigert
  cTrader bij de volgende start het bewaarde paar, autoriseer dan opnieuw.
* Op een server: `deploy/neonfx-set-ctrader` vraagt de waarden en zet ze in `.env` (zie
  `deploy/README.md` voor de serverinstallatie, back-ups en updates).

### Als de broker niet bereikbaar is

* **Bij het opstarten:** is er een broker ingesteld maar lukt verbinden niet, dan staat de bot op
  pauze. Hij heeft dan geen koersen, opent en sluit niets en laat open posities staan zoals ze
  zijn. Hij probeert het na 1, 2, 5 en 10 minuten opnieuw en daarna elk kwartier. De bot schakelt
  dan nooit over op de simulator, ook niet met `NEONFX_SIMULATOR=on`: nagemaakte koersen zouden
  papieren trades openen en sluiten. Zijn de gegevens van een broker maar voor een deel ingevuld,
  dan pauzeert hij ook en meldt hij wat er ontbreekt. Op `/` staat tijdens een pauze de gewone
  statuspagina; daarna verschijnt de terminal weer.
* **Geen enkel brokergegeven** (bijvoorbeeld door een lege `.env`): de bot staat op pauze en
  probeert niets. Hij meldt dit als fout in het logboek, als bericht en in de controles
  *Brokerverbinding* en *Koersen*. Vul de gegevens in en start hem opnieuw.
* **Onderweg:** valt de verbinding weg of komen er twee minuten geen koersen, dan wacht het
  handelen. Eerst worden de gemiste candles opgehaald, en pas als die er allemaal zijn handelt
  de bot weer. Lukt dat niet, dan blijft hij wachten en probeert hij het opnieuw.
* Stops en targets van de papieren rekening worden alleen bewaakt zolang er koersen zijn. Na een
  onderbreking sluit een positie tegen de koers van dat moment. Die kan slechter zijn dan de stop.

### Taal

De terminal volgt de taal van je browser (Nederlands of Engels). Met de knop **NL/EN** rechtsboven
wissel je direct. Gangbare handelstermen (stop loss, take profit, spread, pips, lots) blijven zoals
Nederlandse traders ze gebruiken.

### Meldingen op je telefoon

De bot stuurt een bericht bij start/stop/crash, als een strategie wordt ingezet, gepromoveerd,
gedegradeerd of gebankt, bij een nieuwe les, bij een risk-guard-blokkade of margin call, en
elke handelsdag een **dagrapport**. Met `NEONFX_NOTIFY=all` krijg je ook elke fill en close.
Stel één of meer kanalen in (in `docker-compose.yml` of als omgevingsvariabele):

| Kanaal | Instellen |
| --- | --- |
| **Telegram** | Stuur `/newbot` naar @BotFather en kopieer de token. Stuur je bot een bericht en open `https://api.telegram.org/bot<TOKEN>/getUpdates` voor je `chat.id`. Zet `NEONFX_TELEGRAM_TOKEN` en `NEONFX_TELEGRAM_CHAT`. |
| **ntfy** (geen account nodig) | Installeer de ntfy-app, abonneer op een lang, willekeurig onderwerp en zet `NEONFX_NTFY_URL=https://ntfy.sh/<onderwerp>`. Iedereen die het onderwerp kent kan meelezen, dus kies iets onraadbaars. |
| **Discord** | Kanaalinstellingen → Integraties → Webhook. Zet `NEONFX_DISCORD_WEBHOOK`. |
| **Slack** | Incoming Webhook. Zet `NEONFX_SLACK_WEBHOOK`. |
| **Eigen systeem** | `NEONFX_WEBHOOK` ontvangt JSON `{"event","text","time"}`. |

Tokens worden alleen uit de omgeving gelezen en nooit gelogd. Zet ze niet in git.
* Instellingen via omgevingsvariabelen (zie `docker-compose.yml`): `NEONFX_AUTO`, `NEONFX_LAB`,
  `NEONFX_MODE` (`explore`/`strict`), `NEONFX_RISK`, `NEONFX_TF` (`H1`/`H4`),
  `NEONFX_LAB_DUTY` (0.1–1, aandeel CPU-tijd voor het lab), `NEONFX_PORT`, `NEONFX_HOST`,
  `NEONFX_DATA`, `NEONFX_SIMULATOR` (`on`/`off`, standaard `off`).
* Sneller data verzamelen: `NEONFX_MAX_STRATEGIES` (strategieën tegelijk, standaard 3),
  `NEONFX_MAX_OPEN` (open posities van de autopilot, standaard 6) en `NEONFX_MAX_PER_CCY`
  (posities per valuta, standaard 3). Meer strategieën tegelijk geeft meer trades; elke strategie
  houdt zijn eigen regels en begint op proef met klein risico. De risk guard (maximaal aantal
  posities, dagelijkse verlieslimiet) blijft gelden.

De bot handelt met papiergeld: op de koersen van een demo-account, of met de simulator aan op
nagemaakte koersen.
Er gaan nooit orders naar een rekening met echt geld.

## How the price feed works

The simulator (`src/core/market.ts`) models each currency's value, not each pair, so
every cross is always consistent with its USD legs (EUR/JPY = EUR/USD × USD/JPY, no
triangular arbitrage) and correlations between pairs emerge naturally. Moves come from a
dollar factor, a risk-on/risk-off factor, a European bloc, a commodity bloc and
idiosyncratic noise, with an intraday liquidity profile, stochastic volatility regimes and
occasional news-style jumps. Daily volatility per pair lands in the realistic 0.4–0.9% range.

* At start-up it anchors to the latest **ECB reference rates** (via frankfurter.app) when
  the network allows, otherwise to built-in reference rates. After the first session it
  resumes from your last prices so open positions stay consistent.
* It generates ~250 trading days of H1 history and 3 days of M1 history, skipping the
  weekend close, and aggregates every timeframe from those so they always agree. H4 and D1
  bars use the New York close (17:00 ET), like most FX brokers.
* Spreads widen around the 17:00 New York rollover and in thin hours.
* It follows real FX hours: prices freeze from Friday 17:00 to Sunday 17:00 New York time and
  the reopen gaps, like the generated history. Market orders and manual closes are refused
  while closed (pending orders can still be placed). *Risk & account → Weekend practice*
  keeps the simulator running for practice.
* It is a random walk with no predictable edge. Backtests on simulated data show how a
  strategy behaves mechanically, not whether it makes money. Use the CSV import for that.

## The paper account

* USD account, default $10,000, leverage 1:30, $3.50 commission per lot per side
  (all adjustable under *Risk & account*).
* Longs fill at the ask and close at the bid; shorts the reverse. Stops fill at the market
  price when touched (so a gap fills worse than the stop, as in real life).
* P/L and margin are converted to USD at live rates, including crosses.
* Margin call warning below 100% margin level; stop-out closes the biggest loser below 50%.
* Hedging is allowed (several positions per pair), each with full margin.
* State is saved in your browser's local storage.

Not modelled: overnight swap/rollover interest, broker requotes and partial fills.

## Project layout

```
src/core/       pure, tested logic
  market.ts       currency-factor market simulator
  account.ts      order/position engine, margin, stop-out, risk guard
  risk.ts         position sizing and trade preview
  indicators.ts   SMA, EMA, RSI, MACD, Bollinger, ATR, Stochastic, CCI, ADX, Williams %R
  backtest.ts     strategies and the event-driven backtester
  genome.ts       strategy genomes: mutation, crossover, market context
  lab.ts          genetic search with walk-forward validation
  dataQuality.ts  what is wrong with a price series (impossible, missing, doubled or old bars)
  evidence.ts     how much the results say after so many tries (t-value, luck bar)
  record.ts       small checks of what a value is, for saved data
  health.ts       the checks of the bot on itself: only fine when it was seen to be fine
  dataId.ts       identity of a score: the price data, all score settings and the calculation (SHA-256)
  scoreSettings.ts  every setting a score of the lab is made with, in one place
  sha256.ts       SHA-256 in plain TypeScript, for the bot, the browser and a worker alike
  autopilot.ts    automated trading, probation/promotion/benching, lessons
  signals.ts      technical consensus
  analytics.ts    currency strength, correlation
  csv.ts          OHLC import for common broker formats
  command.ts      command-line parser
  i18n.ts         Dutch translation (dictionary + message patterns)
  time.ts         FX market hours, New York close, sessions
src/ui/         DOM + canvas UI (chart, ticket, desk, analysis, backtest, autopilot)
bot/            the headless 24/7 bot (Node): API, notifications, prices from OANDA and cTrader
  feed.ts         the bot's one price source: which one its settings allow, paused without it,
                  and the attempts to connect
  bars.ts         the bars of a broker feed: their maximum length, and the repair after a gap
  labData.ts      which price data the lab gets (broker history, files, live series, simulator)
  savedState.ts   everything the bot keeps, and the checks on all of it
  stateFile.ts    the bot's state on disk: which file is used at the start, when the bot waits for
                  its owner, what is kept first, and the checks before and after writing
  accountOrder.ts whether one saved account holds everything of another one
scripts/        trial-broker.mjs: a stand-in broker for trials on a copy of the bot's data
tests/          vitest suites for everything in src/core and bot
```

### How it fits together

Prices come from one source (`bot/feed.ts`): the broker's demo prices. Without a broker there are
none and the bot is paused, unless the simulator is allowed (`NEONFX_SIMULATOR=on`) and nothing
says that there should be a broker. The paper engine (`account.ts`) opens, values and closes every trade on those
prices. The autopilot turns the signals of its strategies into paper orders, and the engine
checks each order again: market open, valid prices, risk per trade, number of positions, daily
loss and margin. The lab searches for rules on its own data in the meantime. Its scores only
count for the data and settings they were made with, and only scores that may decide something
reach the autopilot and the dashboard. Every trade is saved at once; after a restart the bot
goes on from the saved state and does not open the same signal again.

### Paper and demo only

* All trading happens in the paper account. The cTrader connection has no message for an order
  and only signs in to demo accounts on an endpoint that is not for live accounts: an account counts
  as demo only when cTrader says so (`isLive: false`), and the authorisation has to be for that very
  account. Its client
  also refuses, before anything is sent, every message that is not for signing in, the accounts,
  the symbols, prices or bars (`MAY_SEND` in `bot/ctrader.ts`), so later code can't send an order,
  a close, a cancel or a stop change by mistake either.
* **Nothing is ever sent to OANDA but a question for data** (GET, without a body): no order, no
  close and no other stop, not even on a practice account. There is no code that could do it, so
  no setting can turn it on. `NEONFX_OANDA_TRADE` is ignored, and the bot says so. Tests run the
  real built bot on a made-up OANDA with every setting that had to do with copying, and look for
  orders in the built code.
* An earlier version could copy trades to an OANDA practice account. Trades that were copied then
  may still be open there, with the stop and target they had. The bot keeps what it knows about
  them, does nothing with them, and says at each start that they have to be checked by hand.
* Only the demo addresses are used, as lists of one: OANDA's practice API (`resolveBaseUrl`) and
  cTrader's `demo.ctraderapi.com` (`resolveCtraderUrl`), or an address on this computer for tests.
  Any other address is refused before it is used, also a live one under a name that is not known
  here. The list of cTrader messages that may be sent can't be changed while the bot runs.

### Tests

```bash
npm ci
npx tsc --noEmit        # types
npm test                # everything
npx vitest run tests/paperEngine.test.ts tests/paperIsolation.test.ts tests/oanda.test.ts   # the paper engine, and nothing that goes to a broker
npx vitest run tests/feed.test.ts tests/dataQuality.test.ts             # prices, connection and data
npx vitest run tests/accountOrder.test.ts tests/stateFile.test.ts tests/savedState.test.ts   # which saved state is used
npx vitest run tests/autopilotHardening.test.ts tests/scoreChange.test.ts tests/health.test.ts
npx vitest run tests/botStart.test.ts   # builds and starts the real bot, without any connection to the outside
npm run build && npm run bot:build
```

No test reaches a broker or a server: every broker is made up. For a trial of the built bot on a
copy of its data, see the comment in `scripts/trial-broker.mjs`.

### What HOLD means

HOLD is the bot's pause for its owner. It lasts until the bot is started again. On hold:

* the price feed gives nothing (`PriceFeed.hold`): no broker and no simulator is used, so no trade
  opens and no stop, target or waiting order is filled;
* the trading round, the autopilot round and every request from the terminal first ask
  `blocked()` (`bot/main.ts`), which also checks the lock and the files: on hold they do nothing,
  and the terminal gets the reason;
* nothing is saved or written over (`StateFile.save` returns false). The bot keeps its own last
  state once under a new name when it is nowhere else; the simulated market is not saved either.

It starts when the saved states don't agree, when no saved state can be used and a file that may
hold one is damaged, when something else changed one of the files, when
the folder or a file can't be read for ten looks, when a lock can't be looked at (at the start),
when another bot uses the folder (at the start)
and when another bot has taken it over (while running).

When the folder does not answer the look for the lock, ownership is unknown, and unknown is never
taken for yes (`StateFile.owns`, `doubt`). Until a look gets an answer, `blocked()` stops every
round and request, nothing is saved, and a save whose rename already went through does not count
as saved yet. An answer brings the bot back (still the owner) or puts it on hold (taken over); ten
looks without one put it on hold as well. Every round and every request from the terminal is a
look, so that is usually a little less than ten seconds. When the bot is the owner again and the
state file holds exactly the bytes of that save, the save counts after all (`StateFile.confirm`):
the bot then knows what it saved and when. Anything else in the file means hold. The same holds
when only reading the file back right after the rename failed. A save that failed only because
ownership could not be checked is made again as soon as it can (`StateFile.owed`, asked by
`blocked()` in `bot/main.ts`), and not with the next round of saves. Its message stays until that
save goes through: the status never says saved for a state that is on no disk. The same holds for
a state file that is gone while the bot runs. The status page and the API stay up; the
account they show may be the wrong one. An OANDA connection that was already open stays open
while ownership is unknown (it only asks for prices and never writes a file), and its prices are
not used. A cTrader session is closed at once (`CTraderMarket.pause`, called by `blocked()`): it can
renew the token pair, and so make the pair of a bot that uses the folder now useless. Every
message to cTrader, also a heartbeat, a renewal, a reconnect or a load of history that was planned
before, first asks `brokerMay()` in `bot/main.ts`, which is only a yes when `StateFile.mayWrite`
gives 'yes' right then; a no closes the session as well. A connection that was begun before the
session was closed is never used, also when it opens later, and nothing that comes in on a closed
connection is handled. When a look shows again that the bot owns the folder, `blocked()` asks
`brokerMay()` once more and only then makes a new session (`CTraderMarket.resume`: a new connection,
authorised again, the missed bars fetched before prices). A new cTrader token pair is only written
while the bot provably owns the folder (`StateFile.mayWrite`, `OwnedWrite`): a pair that came in while
that is unknown waits in memory and is written before the new session, and a bot that lost the
folder never writes it. Going on hold closes the broker
connection, as starting on hold does, and a connection that comes in after that is closed at once
(`BrokerLink`).

A lock counts only for the run that made it: it holds that run's id, and `StateFile.owner` checks
it at every look, so a lock that was removed by hand and made again with the same number ousts the
first bot. Only a lock that is not there is gone: any other error when looking at it means that the
new bot does nothing (`StateFile.own`); so does a folder that can't be listed when it starts. Only the
bot that owns the folder writes the terminal token (`loadOrCreateToken` in `bot/api.ts`) and the log
file: `logToFile` in `bot/main.ts` is false until ownership is known, and then asks
`StateFile.mayWrite()` at every line, so 'unknown' and 'no' never add to or rename the log. An error
that stops the start (`Fatal`) is said on the bot's own output only. Before the claim the bot makes
only the data folder itself, and only when it is not there yet. The `history` folder in it is made
in the claim itself and nowhere else (`Ownership.folders`, `StateFile.own`, `makeHistory` in
`bot/history.ts`): right after the run made its lock, after one more look that says 'yes', and with
one more look right after. A lock that was just made can't be taken over before it has stood still
for 20 s, so no other bot can own the folder at that moment, but for one that stands still for that
long at that very spot, or a lock removed by hand. Only a 'yes' at the look right after lets the claim
go on: on 'no' (taken over) and on 'unknown' (the folder can't be looked at) the claim stops for good.
The run then removes no old lock, starts no beat (`beat` and `release` do nothing for a run whose
claim did not go through), opens no broker, writes nothing, and removes nothing that it made. Each run that takes the folder over makes the
folder in its own claim, so a run that is too late finds it there (`EEXIST`) and changes nothing.

The heartbeat (`StateFile.beat`) first looks whether this run still owns the folder, and skips the
beat when it does not or when that can't be checked. It then opens the lock and touches it through
that descriptor, only when it is the very file this run made (device and inode, kept when it was
made) with this run's id in it. So a lock that gets the same name in between is never touched. The
owner check compares the same identity. Giving the folder back renames nothing: the lock keeps its name, and `given` is written into it
through the file it was opened as, only when that is the very file this run made with its run in it
(`StateFile.release`). No name is made, moved or removed, so another run's lock is never touched,
whenever it gets that name. A starting bot takes a lock as given back by that mark, or by `.given`
in its name as earlier versions did. A lock whose content can't be read is never taken for given
back: the new bot then does nothing, as for any lock it can't look at (`StateFile.givenBack`). When it can't be checked at the stop that this run still owns the
folder, nothing is given back, and the next bot waits until the lock stands still. The terminal token is never
written over: a new one only gets the name with `link` (fails when a file has it), and a file
without a usable token is first renamed aside and only replaced when it is the very file that was
looked at (same inode, size, time and text); otherwise it gets its name back and is used. After an
uncaught error the state in memory is never saved over the checked one: it is kept aside as
`neonfx-state.crash-….json`, which no start reads, and the next start goes on from the last save.
From the crash on nothing of what is in memory is saved by any route: not the simulated market, and
no save that was still to be made or confirmed. A new cTrader token pair is only written while the
bot provably owns the folder. This holds for whatever is thrown, also `null`, a string or a number:
the crash is marked first, before anything is read from what was thrown, and each step after it
(the log line, the copy aside, giving the folder back, the message) runs on its own, so one that fails
stops neither the others nor the exit with code 1. What is said about the error is bounded (a stack to 8,000
characters, anything else to 1,000) and holds no secret: the bot's own tokens, webhook addresses and
terminal token are replaced by `[redacted]` wherever they appear, and so is what looks like a secret
(`token=…`, `Authorization: Bearer …`, a field named `password`). The message to the owner, which goes
through an outside service, never holds the content of a thrown object, only that one was thrown.
When masking fails, nothing of the error is said. A name counts the same in a text as in a field (also `auth=`, `session:`,
`"webhook":`, `pin=`, `key:`, `otp=`, `jwt=` and `sig:`, however written). An error that stops the
start is described the same way, also one that comes while the start still waits for a broker; the bot
then stops with exit code 1 and saves nothing. A value on a line under its name (`token:` and the
value below it) is masked with that whole line. Of a long text only the first part is looked at, and
the last piece that was looked at is not said: a secret that was cut in two there does not come
through as a half. Between a name, its separator and its value any white space may stand, also a
non-breaking space. Every secret name in a text is looked at where it stands, also inside a value
that is already masked: what one name masks never hides the value of another. A masked value that
ends with the word `Bearer` or `Basic` does not take the word away from its credential: that is
masked too, also on the next line. After `:` a Bearer or Basic value runs to the end of its part, as
any other value does. A text whose lines do not end with `\n` (a carriage return, U+2028 or U+2029
only) is still read once.

### How this is checked

| Kind of evidence | What |
| --- | --- |
| Proven by tests with real processes | One bot per folder: separate Node processes started at the same moment, killed with `SIGKILL` while saving, frozen with `SIGSTOP` past the wait (`tests/ownership.test.ts`). The real built bot: a second bot, two at once, a crash and restart, a folder taken over while it trades, taken over while only the autopilot round runs, a folder that does not answer for a moment, files changed while it runs (`tests/botStart.test.ts`). |
| Tested in one process, with a disk that can be stopped at each step | Power cuts and other writers at every write, sync and rename; another bot that takes over right after the last look and right before the rename; a folder that can't be listed, or does not answer the look for the lock before a save, before and after the rename, with and without a takeover, and then answers again (`tests/savedState.test.ts`, `tests/stateFile.test.ts`). |
| Tested with made-up brokers | OANDA answers of every kind, also about orders: only GET requests for prices and bars leave the bot. cTrader: order messages and unknown ones are refused before they are sent; live accounts and every address but the demo one are refused (`tests/paperIsolation.test.ts`, `tests/ctrader.test.ts`, `tests/botStart.test.ts`). The real built bot on a made-up cTrader demo account: once taken over (also by a real second bot while the first one stood still, and also when a pair was being renewed at that moment) it closes its session, connects no more, asks for no new token pair and never writes the token file again, byte for byte, inode and time; while ownership is unknown its session is closed at once, also with nothing to send, also with a load of history under way, and a renewal that was planned asks nothing; once the folder answers, a new session is made only after a new look, and a pair that waited is written before it; a refused bot opens no session (`tests/botStart.test.ts`, `tests/ctrader.test.ts`). |
| Only checked by reading the code and its build | The built bot contains no HTTP method but GET (OANDA) and POST (messages to the owner), and no cTrader message for an order (`tests/botStart.test.ts`, `tests/paperIsolation.test.ts`). Notifications only go to the addresses that are set for them. |
| Not tested with the real systems | A real OANDA or cTrader connection, Docker, the server, running for weeks, a real power cut, a network folder, a clock that is set while the bot runs. |

### Known limits and open risks

* **No proven edge.** No strategy has shown a profit that can be told from luck. Nothing here
  makes the bot fit for real money.
* **The last 20% of the data helps to choose.** It is shown as an extra check, with the luck
  bar. Independent evidence needs data that takes no part in choosing; that changes how rules
  are selected and is not done. `docs/holdout-voorstel.md` is the proposal for it.
* **The luck bar is a minimum.** Trades at the same time on pairs that move together count as
  separate ones, so the real uncertainty is larger.
* **The real cTrader connection, the server and running 24/7 are not tested here.** The tests
  use made-up brokers. If the real history fails the checks, the lab keeps its current data (or
  stays temporary) and says so under *History*. If the recent bars fail them at the start, the
  bot stays paused and says why under *Broker connection*.
* **The simulator is allowed for a whole data folder, not for one account.** With
  `NEONFX_SIMULATOR=on`, no broker setting at all and no `ctrader-tokens.json` in the folder, the
  bot trades on made-up prices in whatever account is there. It can't tell which prices that
  account was traded on before. It says so at every start; use a data folder of its own.
* **Stops only work while there are prices**, and the paper account has no swap, requotes or
  partial fills. Every pair uses one conversion rate for its whole history.
* **After a lost or damaged state file** the trades since the good copy are lost from the state.
  That copy is at most an hour old as long as saving works. A damaged file is kept; a lost one
  can't be. A position that was closed after that copy is open again: its stop and target are then
  checked against the prices of that moment. When nothing usable is left, the bot starts a new
  account: keep backups elsewhere.
* **The bot rather waits than guesses.** When it is not clear which saved state is right, it
  stays paused until its owner has chosen, also when that takes days. Until then no stop is
  checked. It also waits when more than 2,000 trades came in between two files, because the
  account keeps no more than that, and after going back to a version of the bot that does not
  number its saves. An older backup that is put back on its own can't be told from
  a file that lost its newest data: a newer copy is then used, and the backup is kept.
* **The numbers and the checksum are no protection against somebody who forges them.** They show
  what the bot itself saved, and what was damaged or changed afterwards. A snapshot of the whole
  running computer, with its memory, that goes on next to the original uses the same numbers.
  Then only the accounts can tell the two apart.
* **One bot per data folder.** A bot claims the folder with a numbered lock (made only when that
  number does not exist yet) before it reads or writes a state, and touches it every second. A
  second bot that sees the newest lock change does nothing at all. A lock that stands still for
  20 seconds is taken for one of a bot that stopped without giving it back: the next bot takes the
  next number. Before every write a bot checks that its lock is still the newest. What this does
  not cover:
  * **One computer, one local disk.** On a network folder (such as NFS) or with two computers on
    one folder, a change of a lock can be seen late. Then the comparison of the files below is
    the only protection.
  * **A bot that is frozen for more than 20 seconds** (a paused container, a computer that
    sleeps, a blocked process) is taken for stopped when another bot starts. That one takes over;
    the frozen one stops at its first look after it wakes up, and keeps what it had not saved.
    When that is more than the other one has, both wait for the owner.
  * **Only one moment can't be guarded:** the last look (at the lock and at the file) and the
    rename that replaces a file are two steps of the system. A bot that is frozen exactly between
    them and is taken over meanwhile can't write over a newer state of the other bot: that one,
    when it starts, finds the unfinished write and goes on with it or keeps it, before it saves
    anything itself. The frozen bot's rename then fails, or puts that same state in place, and it
    stops at once without saying that it saved (`tests/savedState.test.ts`, *another bot that takes
    over in the last moments of a save*). Something that is not a NEONFX bot and writes exactly
    there, in much less than a thousandth of a second, can be written over without a trace.
  * Without the lock (when it fails), two bots are noticed at the next look after one of them has
    saved, normally within a second. Up to then both trade, each in its own paper account. Then
    both stop, and after a restart the owner has to choose.
* **Only known names are guarded:** `neonfx-state.json`, its copy, the unfinished writes of both
  and `unsaved` files. Other files, such as a backup with a name of its own, are never written
  over, but don't count either. A program that writes straight into a file can still be busy
  when the bot keeps it. It then keeps what was there at that moment, and stops.
* **A bot that can't save goes on trading** in its memory. It says so under *Saved state* and in
  a message. When it then stops, everything since the last save is gone. When a file can't be
  read, that lasts ten looks (about ten seconds) at most, and then the bot waits.
* **Without a lab that is running and has real prices, a lesson can't be confirmed** after a
  change, and goes after a day. It is then only learned again from paper trades.
* **A strategy on probation without a score keeps its place** until it has a score again, or its
  own paper results decide. That is on purpose: without a fair comparison nothing replaces it.
* **Lessons about the spread** go by paper trades alone: history has no spreads.
* **The risk of an active strategy** is still scaled by all its paper trades, also those with
  earlier costs: between half and one and a half times the normal risk per trade.

## Broker connection (OANDA practice) and remote view

* `NEONFX_OANDA_TOKEN` gives the bot OANDA's real prices and candle history (and a pause when
  OANDA can't be reached), and nothing else: nothing is ever sent to OANDA but a question for
  data. Only the practice API is allowed; real-money accounts are refused on purpose. See
  `bot/oanda.ts`.
* The terminal's **24/7 Bot** tab shows the bot through its token-protected API
  (`/api/status`, `/api/control`) and can switch its autopilot and lab.
* With the simulator on, the simulated market of the bot is saved hourly and restored after a
  restart, so history and prices continue.

## Going live

Real-money trading is deliberately not supported. Run on a practice account for a long time,
keep the risk guard on, and remember that a strategy that worked on history or on a demo is
still not a guarantee.
