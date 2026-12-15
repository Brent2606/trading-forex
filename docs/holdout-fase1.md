# Onafhankelijke holdouttoets — fase 1 (R-12B)

Het doel van deze toets: een keuze van de lab-regels vastleggen vóór er één koers van de
toetsperiode bestaat, en die keuze na afloop precies één keer beoordelen. Het werk komt in vier
bouwstappen, die elk apart worden beoordeeld. Deze stap, R-12B1, levert alleen de rekenkern in
`scripts/holdout/`: de kalender, de exacte beslissing met Holm, de gedeelde backtest met kosten en
financiering, en de tabellen. Er is nog **geen commando** om iets vast te leggen of te toetsen.
De controle van de invoer (§2) volgt in R-12B2, het register en de eenmalige toets (§4) in R-12B3,
en de commando's (§3), de repetitie en de meting (§7) en de beperkingen (§8) in R-12B4.

Alles werkt uitsluitend in PAPER/DEMO. Er zijn geen brokerverzoeken, geen echte orders en geen
netwerk. De tests gebruiken alleen verzonnen koersen en trades. Er is geen echte ronde vastgelegd,
getoetst of gepubliceerd. Een echte ronde wordt pas vastgelegd en getoetst na apart akkoord van
Brent.

## 1. Vaste keuzes

| Keuze | Waarde |
| --- | --- |
| Vastlegmoment T | vrijdag 15-01-2027 17:00 New York (22:00 UTC) |
| Rust | 2 weken, zonder trades en zonder ontwikkelscores |
| Toetsvenster | [zondag 31-01-2027 17:00, vrijdag 14-01-2028 17:00) New York, 50 handelsweken |
| Week | zondag 17:00 New York (inclusief) tot de volgende zondag 17:00 (exclusief); de laatste week stopt bij het einde |
| Verschuiven | alleen in hele lokale kalenderweken (`week shift`), met de zomertijdregels van `src/core/time.ts` |
| Regels | de acht die `Autopilot.sync()` kiest (explore, acht lege plaatsen), plus 200 willekeurige controles |
| Controles | één `Rng` met als seed de UTC-datum van T als getal (standaard 20270115); de eerste 200 trekkingen van `randomGenome` met eindige score die de lab volgens `scoreGenome()`/`gates()` valideert; maximaal 100000 trekkingen |
| Kosten | startsaldo 100000, risico 0,5%, hefboom 500, vaste lots 0,1, long en short, commissie 3,5 per lot per kant, stopslip 0,2 ATR |
| Spreads | *vast*: de vaste spread van elk paar; *variabel*: `rolloverSessionSpreadMult`; plus een echte herhaling met dubbele spread voor elke variant |
| Financiering | `financeTrades` uit `src/core/financing.ts`; positief is kosten, negatief is opbrengst |
| Foutbudget | 4 rondes van 1,25%, samen 5%; één lopende ronde tegelijk; geen hergebruik van vensters |
| Groepsdrempel | t ≥ 2.313 (eenzijdig 1,25%, df = 49), zie §6 |
| Holm | 3.109, 3.062, 3.006, 2.940, 2.858, 2.750, 2.594, 2.313 |
| Minimum | 500 getelde trades voor de acht én voor de controles, in beide varianten |

### Waarom twee weken rust

* De weeksommen van de acht hangen ongeveer 0,16 samen met de week ervoor; na één week is die
  samenhang grotendeels weg.
* Eerdere weken leverden in de metingen voor het voorstel geen meetbaar voordeel op.
* Eén week is het minimum, de tweede is marge. Die marge geeft ook tijd om het record te publiceren
  voordat de eerste meetelde kaars bestaat.

### Waarom 50 weken

* Inclusief rust is dat precies één jaar: elke maand komt één keer voor.
* Bij ongeveer 83 trades per maand verwachten we zo'n 950 trades van de acht. De grens van 500 is
  dus een lage ondergrens die alleen bij duidelijk te weinig handel ingrijpt.
* Met 102 weken wordt de toets gevoeliger bij 0,15R, maar dan komt het antwoord een jaar later.

## 5. Backtest, financiering en rapport

* Eén gedeelde `runBacktest`-configuratie voor de acht en de controles, zoals `genomeR()`. Eerdere
  kaarsen dienen alleen als opwarmtijd. `allowEntry` weigert elk signaal op een bar vóór de start. De
  reeks wordt afgekapt op het exclusieve einde, zodat open posities op de laatste bar sluiten. De
  week van een trade is de week van de signaalbar `candles[entryIdx - 1].t`.
* Vóór elke vaste run wordt gecontroleerd dat `spreadMult: () => 1` exact dezelfde trades geeft. Bij
  een verschil breekt de toets af.
* Volledigheid: `seriesProblem(..., 'H1')` op de hele reeks die de backtester ziet (ook de
  opwarmbars), geen enkele bar terwijl de markt dicht is, ook niet in de opwarmperiode, elk uur waarin
  `isFxOpen` geldt tussen start en einde, en een eerste bar precies op de start. Een ontbrekend paar,
  een gat of een extra bar bij gesloten markt geeft `niet te beoordelen`.
* `financeTrades` wordt op elke run toegepast, ook die met dubbele spread. Een trade met `r = null`
  telt niet mee in R-cijfers of tradeaantallen, maar zijn dollars en equity wel.
* Uurlijkse equity per paar: `equity[i]` min de cumulatieve financiering. Voor open trades geldt
  `rolloverNights(entry, t+1u) × tarief × pip × units × quoteToUsd(close)`, voor gesloten trades
  hun eigen `financing` vanaf de exitbar. De afwijkingen van het startsaldo worden over paren en
  regels opgeteld, met de laatste waarde doorgetrokken over ontbrekende uren. De drawdown is de
  grootste daling van een top naar een later dal, beginnend bij het startsaldo, in % van het
  startsaldo en in R (startsaldo × 0,5%). Voor de acht samen staat die op één startsaldo.
* De tabellen (`tables.ts`) geven per regel, voor de acht samen en voor de controles: aantal trades,
  som R, gemiddelde R, netto USD, drawdown in % en in R, en ongepaarde trades (paar, signaalbar en
  kant zonder tegenhanger in de andere variant). Voor de controles staan er een mediaan, een kwartiel
  (rangnummer `ceil(p·n)`), het minimum en het maximum. Verder bevatten ze het verschil
  variabel − vast, alle afzonderlijke controles en Holm. De weekcijfers (acht samen, controles samen,
  en hun verschil variabel − vast) zijn doubles van de gefinancierde `r` in vaste volgorde; de
  beslissende weeksommen in hele micro-R staan er apart en als zodanig benoemd naast. Per variant staan
  het weekgemiddelde, de gewone en de Newey-West-standaardfout (in R) met hun t, de controles op
  minimaal 500 trades per populatie en op volledige koersen, en de financiering (kosten, opbrengsten en
  aantal trades over een woensdag) per run en populatie.
  Ook een ronde die niet te beoordelen is, krijgt alle tabellen. Tabellen beslissen niets.

## 6. De exacte beslissing (micro-R)

* Elke niet-lege gefinancierde `r` wordt per run precies één keer `BigInt(Math.round(r·1e6))`. Alle
  sommen, producten, vergelijkingen, rangordes en de kalibratie gebruiken daarna gehele getallen.
  Er wordt nergens een geaggregeerde double afgerond en er wordt geen epsilon gebruikt.
* Met de weeksommen x (ook weken zonder trades) en W = 50 geldt: S = Σx, d_t = W·x_t − S,
  D_k = Σ d_t·d_{t−k} en V = 5·D_0 + 2·Σ_{k=1..4}(5−k)·D_k. De gewone toets slaagt als S > 0,
  D_0 > 0 en S²·W(W−1)·q² ≥ p²·D_0. Newey-West slaagt als S > 0, V > 0 en 5·S²·W(W−1)·q² ≥ p²·V,
  met drempel p/q en q = 1000.
* Per variant zijn nodig: beide t-toetsen, een positief totaal, een positief totaal bij dubbele
  spread, beide helften positief (eerste ⌈W/2⌉ weken en de rest), een positief totaal zonder de
  grootste trade, zonder het grootste paar en zonder de grootste regel, en S8·nC > SC·n8. Bij minder
  dan 500 trades of onvolledige koersen is de uitkomst **niet te beoordelen**, en dat gaat voor alles.
  **Gehaald** is het alleen als alles in beide varianten slaagt; anders is het **niet gehaald**.
* Holm komt pas na een geslaagde groep. Per regel geldt M = max(5·D_0, V). Regels worden gerangschikt
  op de zwakste variant van 5·S²·W(W−1)/M, vergeleken met kruisproducten. Bij stap j moet in beide
  varianten 5·S²·W(W−1)·q² ≥ p_j²·M gelden. Bij de eerste mislukking stopt Holm.
* **Afronding**: de tabellen tellen de doubles `r` op, de beslissing telt de afgeronde micro-R op.
  Per trade kan dat tot een halve micro-R verschillen, en de getoonde t is een tweede afronding
  (Number en wortel). Bij een geval precies op de grens kan de getoonde t dus 2.313 laten zien terwijl
  de toets niet slaagt, of andersom. Alleen de gehele berekening telt.
* De drempels worden als tekst met drie decimalen vastgelegd. Ze komen uit de eindige
  Student-t-verdeling (A&S 26.7.3, als recurrentie), omgekeerd met bisectie op [0, 20] tot een breedte
  kleiner dan 1e-9, en daarna naar boven afgerond op duizendsten. Het exacte kwantiel 2,31238 wordt
  dus 2.313.
