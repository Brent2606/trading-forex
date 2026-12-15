# Onafhankelijke holdouttoets — fase 1 (R-12B)

Het doel van deze toets: een keuze van de lab-regels vastleggen vóór er één koers van de
toetsperiode bestaat, en die keuze na afloop precies één keer beoordelen. Het werk komt in vier
bouwstappen, die elk apart worden beoordeeld. Deze stap, R-12B1, levert alleen de rekenkern in
`scripts/holdout/`: de kalender, de exacte beslissing met Holm, de gedeelde backtest met kosten en
financiering, en de tabellen. Er is nog **geen commando** om iets vast te leggen of te toetsen.
De controle van de invoer (§2) volgt in R-12B2, en het register en de eenmalige toets (§4), de
commando's (§3), de repetitie en de meting (§7) en de beperkingen (§8) in R-12B4.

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

## 2. Invoer

Bouwstap R-12B2 controleert drie invoerteksten en maakt daaruit de keuze van een ronde: de acht
regels en de 200 controles. Dat gebeurt in `chooseRound` (`scripts/holdout/selection.ts`), met de
kalender van §1. Deze stap **schrijft niets**: geen bestand, geen register en geen record. Hij leest
ook zelf geen bestanden, geen klok en geen Git; wie hem aanroept, geeft de teksten mee.

### De drie invoerteksten

* **Labstatus**: een kopie van de opgeslagen botstatus (`bot/savedState.ts`). Gelezen worden alleen
  `version`, `lab.hof`, `lab.stats` (`tested`, `dataVersion`, `dataId`, `settingsId`, `bars`,
  `lastBar`, `provisional`, `retest`, `dataKind`) en `autopilot` (`config.tf`,
  `config.maxDeployments` en `blacklist`). `version` moet 1 zijn, `lab.stats.dataKind` moet `real`
  zijn, `autopilot.config.tf` moet `H1` zijn en `autopilot.config.maxDeployments` moet een geheel
  getal van 1 tot en met 12 zijn, zoals de bot dat getal inleest. Deze waarden moeten echt in de kopie
  staan: een ontbrekende waarde wordt geweigerd en nooit aangevuld met een standaardwaarde. Ook de
  lijst `blacklist` moet er echt staan; een ontbrekende of beschadigde lijst wordt nooit stil leeg
  gemaakt. De rest van de autopilot moet de eigen controle van de bot (`parseAutopilotState`) doorstaan.
* **Ontwikkeldata**: `{"source": "...", "datasets": [{"symbol", "pip", "spreadPips", "conv", "candles": [{t,o,h,l,c,v}]}]}`
  met precies die sleutels, in de volgorde van de lab. `source` moet `history H1 · …`, `live H1 · …`
  of `files` zijn; een andere tijdschaal of gesimuleerde koersen worden geweigerd. `conv` is precies
  `{kind:'one'}`, `{kind:'inverse'}` of `{kind:'const', k}` met k eindig en groter dan 0. `pip` is
  eindig en groter dan 0, `spreadPips` eindig en minstens 0. Elk paar komt één keer voor.
* **Financiering**: precies `{source:'broker'|'central-bank', asOf:'YYYY-MM-DD', note, pairs:{SYMBOOL:{longPipsPerNight, shortPipsPerNight}}}`.
  `asOf` moet de UTC-datum van T zijn. `note` is tekst. De paren moeten precies de paren zijn die de lab
  gebruikt. Elk tarief is een eindig getal met een absolute waarde van hoogstens 100; precies +100 en
  -100 mogen. Extra of ontbrekende sleutels, lijsten en tekst in plaats van getallen worden geweigerd.
  De tabel wordt precies zo teruggegeven als hij binnenkwam.

### Strikte JSON en grenzen

* Alle drie de teksten moeten geldige JSON zijn. Een sleutel die twee keer in hetzelfde object staat,
  wordt geweigerd, op elk niveau. Dat geldt ook als één van de twee anders gespeld is met
  escapetekens: `longPipsPerNight` waarin de P geschreven is als de JSON-escape backslash-u-0050, is
  dezelfde sleutel als `longPipsPerNight`. Gewone JSON
  zou stil de laatste waarde houden.
* De grootte telt in UTF-8-bytes, niet in tekens. Het middenpunt `·` in de bronlabels van de bot telt
  dus als twee bytes. Een tekst van precies de grens mag, één byte meer niet:

| Invoer | Grens |
| --- | --- |
| Labstatus | 67108864 bytes (64 MiB) |
| Ontwikkeldata | 268435456 bytes (256 MiB) |
| Financiering | 1048576 bytes (1 MiB) |
| Paren | hoogstens 64 datasets in de ontwikkeldata en 64 paren in de financiering |

* Arrays en objecten mogen hoogstens 64 niveaus diep in elkaar zitten. Dat is een interne grens: zo
  blijft de controle op dubbele sleutels begrensd. Echte invoer is veel minder diep. Er is geen grens
  op het aantal bars of de lengte van een notitie.

### Controle van de koersen

* Elke bar van elke dataset heeft precies `t, o, h, l, c, v` als eindige getallen, met `v` minstens 0.
  Dat geldt ook voor lege en korte datasets.
* Net als `Lab.load` gebruikt de lab alleen reeksen met minstens `minBars` (300) bars. Lege en korte
  reeksen blijven in de invoer staan, maar tellen niet mee: de bruikbare reeksen, de identiteit, de
  keuze en de controles zijn hetzelfde als zonder die reeksen.
* Alleen de bruikbare reeksen krijgen de reekscontrole van de bot (`seriesProblem` op H1): mogelijke
  prijzen, op het uurrooster, strikt oplopend, zonder prijssprong.
* Bij de bron `files` komt daar de controle bij die de bot op prijsbestanden doet
  (`bot/labData.ts`): geen gat langer dan vijf dagen en hoogstens 10% ontbrekende markturen. Die extra
  controle geldt niet voor `history H1` en `live H1`, want de bot doet haar daar ook niet.
* Geen enkele bar in geen enkele dataset mag later beginnen dan het laatste uur dat uiterlijk op T
  gesloten is, ook niet midden in een reeks. Een bar die om T zelf begint, telt dus al als te laat.
  Elke bruikbare reeks moet eindigen met precies dat uur: de vrijdagbar die om 16:00 New York begint
  en om 17:00 New York sluit, precies op T. Een reeks die eerder ophoudt, is verouderd en wordt
  geweigerd.
* Een tijd die later ligt dan het laatste uur van de laatste ronde die de kalender toelaat (ongeveer
  honderd jaar na 2027), wordt al bij het inlezen geweigerd, nog vóór de reekscontroles. Zo'n bar zou
  later toch na T vallen; de vroege weigering houdt de telling van ontbrekende markturen begrensd.
* Pas daarna wordt `scoreIdentity(dataIdentity(source, bruikbare reeksen), instellingen)` vergeleken
  met `dataId`, `bars` en `lastBar` in de labstatus. De volledige identiteit bevat de brontekst en
  wordt alleen binnen het script vergeleken.

### Controle van de ranglijst

De ranglijst wordt in drie stappen gecontroleerd, in de gegeven volgorde. Hij wordt nooit opnieuw
gesorteerd of hersteld.

1. Per plaats: geen dubbele ids, een strategienaam in de vorm van de lab, een score van de huidige
   dataversie en data, en een genoom dat bij zijn id past en al in normale vorm staat. Regels van een
   strategie die deze code niet kent, worden alleen geteld en apart gezet, ook als hun score oud is.
2. De regels van de bot voor de ranglijst, alleen over bekende strategieën en zonder iets te scoren:
   * grootte = max(12, 3 × `maxDeployments`), zoals `bot/main.ts` de lab start;
   * per strategiefamilie hoogstens max(2, ⌈grootte / 3⌉), zoals `Lab.addToHof`;
   * geen twee regels die volgens `similarSignal` dezelfde gok zijn (tweelingen).

   Precies op de grens mag. Een ranglijst die hier niet aan voldoet, wordt geweigerd om die reden,
   ook als er daarnaast een verkeerde score in staat. Onbekende regels tellen hier niet mee: de bot
   zet ze ongewijzigd achter de lijst van de lab.
3. Per regel: `scoreGenome()` geeft precies de opgeslagen score (het tijdstip telt niet mee), de score
   en de gemiddelde R in train zijn groter dan 0, de volgorde klopt met `leaderboardOrder` (gelijke
   regels mogen in elke volgorde staan), en `usableBoard` laat alle regels staan.

### Keuze en controles

* De acht zijn wat `Autopilot.sync()` kiest op een losse explore-autopilot met acht lege plaatsen,
  met de `blacklist` en de `tested` uit de labstatus. Onder 150 geteste regels kiest de autopilot
  niets en wordt de ronde geweigerd; bij precies 150 kiest hij wel. Kiest hij geen acht, dan volgt
  een weigering.
* De 200 controles zijn de eerste 200 trekkingen van `randomGenome` uit één `Rng` met als seed de
  UTC-datum van T, met een eindige score die `scoreGenome()` valideert op dezelfde bruikbare reeksen.
  Na 100000 trekkingen zonder 200 controles volgt een weigering. De financiering heeft geen invloed
  op de acht of de controles.

### Foutmeldingen

Een weigering is altijd een `Refusal` met een vaste tekst. Die noemt alleen de rol van de invoer, een
veldnaam uit de code, een plaats (`leaderboard entry k`, `bar k`), een gecontroleerd paar, een aantal
of grens en de verwachte datum van T. Een melding herhaalt nooit een prijs, een bartijd, een
percentage ontbrekende bars, een bronlabel (dat een rekeningnummer kan bevatten), een niet
gecontroleerd id, een onbekende sleutel of een stuk van de invoer. Een JSON-fout heet alleen
"not valid JSON". Elke soort reeksprobleem heeft één vaste omschrijving.

### Wat gecontroleerd, vertrouwd en genegeerd wordt

Deze lijst is gesloten.

**Gecontroleerd**

* De drie invoerformaten met precies hun sleutels, strikte JSON zonder dubbele sleutels, de
  bytegrenzen, 64 paren en de interne grens van 64 niveaus.
* `version` 1 en de controle van de autopilot zoals bij het laden van de bot (`stateProblem` en
  `parseAutopilotState` in `bot/savedState.ts` en `src/core/autopilot.ts`), `config.tf` `H1`
  zoals de bot die tijdschaal kiest, `config.maxDeployments` van 1 tot en met 12 zoals `bot/main.ts`
  het inleest, de opgeslagen `blacklist` en `dataKind` `real` (`Lab.setData`).
* De stand van de lab: niet voorlopig, geen open hertests, `tested` een geheel getal, `dataVersion`
  een positief geheel getal en de score-instellingen van de lab (`usableBoard`, `scoreSettings`).
* De bronsoort, de paargegevens, elke bar van elke dataset, de filtering op `minBars` zoals
  `Lab.load`, de reekscontrole op de bruikbare reeksen, de extra controle op prijsbestanden zoals
  `fileDatasets` in `bot/labData.ts`, de grens van de laatste kalenderronde en de grens T op elke
  bar, de actualiteit van elke bruikbare reeks en de data-identiteit.
* De ranglijst: ids, strategienamen, dataversie, genomen, grootte, familiegrens en tweelingen zoals
  `bot/main.ts` en `Lab.addToHof`, de scores via `scoreGenome()`, de ondergrens van de score en de
  volgorde van `leaderboardOrder`.
* De keuze via `Autopilot.sync()`, de controles via `randomGenome` en `scoreGenome()`, en de
  financieringstabel met datum, paren en tarieven.

**Vertrouwd** (niet te controleren vanuit de kopie)

* Dat de kopie ongewijzigd van de bot komt.
* Dat `tested` klopt, voorbij de vorm die gecontroleerd wordt, en dat de autopilot pas vanaf 150
  geteste regels kiest.
* Dat `maxDeployments` niet veranderd is sinds de bot startte.
* De volgorde van gelijke regels op de ranglijst.
* Dat de bot die de kopie schreef dezelfde strategieën kent als deze code.
* Dat de tarieven, de bron en de notitie van de financiering kloppen, voorbij hun vorm.

**Genegeerd**

* `account`, `market`, `equity`, `report`, `mirror` en `savedAt`.
* `generation`, `bestScore`, `lastImprovement` en `dataLabel` in `lab.stats`.
* `desc` en `at` van elke regel op de ranglijst.
* Alle velden van de autopilot behalve `config.tf`, `config.maxDeployments` en `blacklist`; de rest
  moet wel de controle `parseAutopilotState` doorstaan.
* Onbekende velden bovenaan de labstatus, die voor andere versies bewaard blijven.
* Ids op de `blacklist` die op de ranglijst staan: `Autopilot.sync()` slaat ze zelf over.
* Regels van onbekende strategieën: die worden alleen geteld en apart gezet.

## 5. Backtest, financiering en rapport

* Eén gedeelde `runBacktest`-configuratie voor de acht en de controles, zoals `genomeR()`. Eerdere
  kaarsen dienen alleen als opwarmtijd. `allowEntry` weigert elk signaal op een bar vóór de start. De
  reeks wordt afgekapt op het exclusieve einde, zodat open posities op de laatste bar sluiten. De
  week van een trade is de week van de signaalbar `candles[entryIdx - 1].t`.
* Vóór elke vaste run wordt gecontroleerd dat `spreadMult: () => 1` exact dezelfde trades geeft. Bij
  een verschil breekt de toets af.
* Volledigheid (keuze A): het koersbestand wordt helemaal gecontroleerd vóórdat de ronde als gebruikt
  telt. Elk paar heeft in elk verwacht marktuur een geldige H1-bar, in tijdvolgorde. Verwacht is elk
  open uur, behalve elk jaar 24 en 31 december van 12:00 tot 17:00 de volgende dag (New Yorkse tijd);
  een bar in die sluitingen mag, maar hoeft niet. Een bar terwijl de markt dicht is, mag nooit, ook
  niet in de opwarmperiode. Een onvolledig bestand wordt geweigerd; de melding noemt alleen het paar
  en het eerste uur zonder bar. Na de markering controleert de backtester de dekking opnieuw met de
  sluitingen uit het vastgelegde record.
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
