# Onafhankelijke holdouttoets — fase 1 (R-12B)

Dit document beschrijft de scripts in `scripts/holdout/`. Ze leggen een keuze van de lab-regels vast
vóór er één koers van de toetsperiode bestaat, en toetsen die keuze precies één keer na afloop.
Alles werkt in PAPER/DEMO. Er zijn geen brokerverzoeken, geen echte orders en geen netwerk. In
deze taak is geen echte ronde vastgelegd, gepubliceerd of getoetst, en er is niets naar een echt
register geschreven.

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

* **Labstatus** (kopie van de opgeslagen botstatus, `bot/savedState.ts`). Het script leest alleen
  `lab.hof`, `lab.stats` (`tested`, `dataVersion`, `dataId`, `settingsId`, `bars`, `lastBar`,
  `provisional`, `retest`) en `autopilot` (zoals de bot die accepteert, mét een opgeslagen
  `blacklist`-lijst: een ontbrekende of beschadigde lijst wordt geweigerd, nooit stil leeg gemaakt).
  Accountgegevens worden niet gelezen of opgeslagen. Regels met een onbekende strategie worden eerst
  apart gezet, ook als hun score van een oudere dataversie is, zoals de bot dat doet.
* **Ontwikkeldata**: `{"source": "...", "datasets": [{"symbol", "pip", "spreadPips", "conv", "candles": [{t,o,h,l,c,v}]}]}`
  met precies die sleutels, in exact de volgorde van de lab. `conv` is precies `{kind:'one'}`,
  `{kind:'inverse'}` of `{kind:'const', k}` (k eindig en > 0); andere velden worden geweigerd, nooit
  overgenomen. `source` moet `history H1 · …`, `live H1 · …` of `files` zijn; een andere tijdschaal of
  gesimuleerde koersen worden geweigerd. Elke reeks moet bestaan uit mogelijke H1-bars op het uurrooster,
  strikt oplopend (`seriesProblem`). Geen enkele bar mag na T sluiten, en elke reeks die de lab gebruikt
  (`minBars` zoals `Lab.load`) moet doorlopen tot en met de laatste bar die vóór T sloot (vrijdag 16:00
  New York): een verouderde reeks wordt geweigerd, ook als de hash in de labstatus erbij past. Pas
  daarna wordt `scoreIdentity(dataIdentity(source, usable), settings)` vergeleken met `stats.dataId`,
  `bars` en `lastBar`.
* **Privacy**: de bronlabels van de bot kunnen een rekeningnummer bevatten (`cTrader demo · <broker>
  <login>`). De volledige identiteit wordt daarom alleen lokaal vergeleken. In het record staan alleen
  `sourceKind` (`history H1`, `live H1` of `files`) en `data` = {aantal paren, bars, laatste bar,
  scorehash, commitment}. De scorehash is de SHA-256 over koersen, paren en score-instellingen zonder
  brontekst, en bindt het record dus cryptografisch aan precies deze data. De `commitment` bindt ook de
  volledige `dataId`, mét brontekst: HMAC-SHA256 over de UTF-8-tekst van die `dataId`, met als sleutel
  de SHA-256 (hex) van de gekopieerde labstatus, gelezen als UTF-8-tekst (bij een geldig JSON-bestand
  zijn dat precies de bestandsbytes). Een andere bron geeft dus een
  ander record, zonder dat het label erin staat. Wie gemachtigd is en de privékopie van de labstatus
  heeft, rekent het na met `dataCommitment(tekst van de kopie, lab.stats.dataId)` uit
  `scripts/holdout/protocol.ts`. Die kopie moet dus ongewijzigd en privé bewaard blijven. Zonder de
  kopie valt een geraden label er niet mee te controleren. Foutmeldingen herhalen nooit de inhoud van
  een invoerbestand (een JSON-fout heet alleen "not valid JSON") en noemen een regel uit de labstatus
  alleen bij zijn plaats op de ranglijst (`leaderboard entry k`), nooit bij een niet-gecontroleerd id.
* **Financiering**: exact `{source:'broker'|'central-bank', asOf:'YYYY-MM-DD', note, pairs:{SYMBOOL:{longPipsPerNight, shortPipsPerNight}}}`.
  `asOf` moet de UTC-datum van T zijn. De paren moeten exact de ontwikkelparen zijn. Elk tarief moet
  een eindig getal zijn met een absolute waarde van hoogstens 100. Extra of ontbrekende sleutels,
  lijsten en tekst in plaats van getallen worden geweigerd. De tabel wordt precies zoals gelezen bewaard.
* **Toetskoersen** (pas na het einde): `{"pairs": {"SYMBOOL": [{t,o,h,l,c,v}, ...]}}`, H1-bars met
  opwarmtijd vóór de start. Alle bars, ook de opwarmbars, moeten mogelijke H1-bars in volgorde zijn.
  In het venster moeten precies de markturen een bar hebben: een ontbrekend uur maakt de ronde niet te
  beoordelen, een bar terwijl de markt dicht is (bijvoorbeeld op zaterdag) ook. Een paar zonder lijst
  en een paar met een lege lijst betekenen allebei "geen koersen" (niet te beoordelen, met alle
  tabellen); een kapotte bar maakt de invoer ongeldig.

Het record wordt geweigerd bij een voorlopige of verouderde stand, of als er nog hertests openstaan.
Dat gebeurt ook bij een score die `scoreGenome()` niet opnieuw geeft (het tijdstip telt niet mee),
bij een genoom dat niet bij zijn id past, bij andere score-instellingen en als de autopilot geen acht
regels kan kiezen. `stats.dataVersion` moet een positief geheel getal zijn (-1 betekent in de lab
"score ongeldig"). De ranglijst wordt gecontroleerd, nooit opnieuw gesorteerd: geen dubbele ids, alleen
regels die `Lab.addToHof` kan opnemen (score > 0 en gemiddelde R in train > 0), en geen regel vóór
een regel die volgens `leaderboardOrder` eerder hoort (gelijke regels mogen in elke volgorde staan).
Regels met een onbekende strategie worden net als in de bot overgeslagen, maar alleen als ze een
strategienaam in de vorm van de lab hebben; in het record staat alleen hoeveel het er waren, niet hun
ids. `Lab.restore()` wordt niet gebruikt.

## 3. Commando's

Alle commando's gaan via één starter, met Node 22, vanuit de checkout:

```
node scripts/holdout/run.mjs record <labstatus.json> <ontwikkeldata.json> <financiering.json> <registermap> <eerste|N:sha256> [week shift]
node scripts/holdout/run.mjs test <registermap> <ronde> <gepubliceerde SHA-256 van ronde-N.json> <toetskoersen.json>
node scripts/holdout/run.mjs rehearsal [seed]
node scripts/holdout/run.mjs power [seed=20270115] [nulperioden=10000] [perioden per voordeel=2000]
```

De starter leest de Git-stand van de checkout waarin `run.mjs` zelf staat (niet van de huidige map),
bouwt met Vite SSR een **verse** bundel van alleen dat ene commando in een nieuwe tijdelijke map, en
schrijft de commit en "schoon of niet" waarvan hij bouwde in die bundel. Daarna controleert hij dat de
checkout tijdens het bouwen niet veranderde, draait de bundel en ruimt de map op. `record` en `test`
gebruiken alleen die ingebouwde stand: een oude bundel van een andere commit of uit een vuile checkout
wordt geweigerd, ook als hij vanuit de juiste map wordt gestart. Code die niet door de starter is
gebouwd, heeft geen Git-stand en wordt geweigerd. Elk commando is een eigen bladmodule
(`*-cli.ts`) die niemand importeert. Zo'n module start alleen in de bundel die de starter voor dát
commando bouwt (de starter schrijft de commandonaam erin); los geïmporteerd doet hij niets. De
gedeelde code (`record.ts`, `test.ts`, `git.ts`, …) start evenmin iets bij het importeren. Een repetitie kan dus nooit de argumenten van `record` of `test` verwerken. De klok
komt van `Date.now()`; er zijn geen vlaggen om klok of Git te omzeilen. Tests geven een eigen klok,
Git-stand en registermap mee. Wat lokaal niet te voorkomen is: wie bewust zelf een bundel bouwt met
een valse ingebouwde stand. Daartegen helpt alleen dat de toets op een schone checkout van de
vastgelegde commit met deze starter wordt gedraaid, controleerbaar voor anderen.

`<eerste|N:sha256>` is de gepubliceerde stand van het register: `eerste` voor de allereerste ronde,
anders het nummer en de gepubliceerde SHA-256 van het nieuwste record.

## 4. Register en waarborgen

* Het echte register is `research/holdout/ronde-N.json` in de gepubliceerde repository, met naast elk
  record `ronde-N.verbruikt` (de ene blik) en `ronde-N.uitslag.json`. In deze taak is er geen enkel
  registerbestand gemaakt. De code-checkout en het register zijn gescheiden: de toets draait vanuit een
  schone checkout van de vastgelegde commit en krijgt het register als aparte map.
* **Canonieke codering**: JSON met sleutels gesorteerd op UTF-16-code-eenheden, zonder witruimte en
  met getallen in de kortste JavaScript-vorm (-0 als 0). Alleen eindige getallen zijn toegestaan. Het
  bestand bestaat uit die UTF-8-bytes plus één regeleinde.
  `sha256` dekt de canonieke bytes van alles behalve zichzelf. `previousSha256` is de SHA-256 van de
  bestandsbytes van de vorige ronde; voor ronde 1 zijn dat 64 nullen. Bij het lezen worden de
  canonieke vorm én de eigen hash gecontroleerd.
* De keten wordt geheel gecontroleerd: nummers 1..N zonder gaten (hoogstens 4) en de schakels. De
  datums moeten zijn wat de week shift geeft, de vensters mogen niet overlappen, het budget moet
  kloppen (0, 125, 250 en 375 honderdsten van een procent al gebruikt) en de soort moet kloppen
  (`echt` of `repetitie`). Een eerdere ronde moet verbruikt zijn voordat er een nieuwe komt. Een
  uitslag zonder verbruiksmarkering en onbekende `ronde-`-bestanden worden geweigerd.
* Elk record wordt volledig op schema gecontroleerd: precies de bekende sleutels, `selectie-1`,
  explore, H1, de seed van T, 200 tot 100000 trekkingen, 8 verschillende regels en 200 controles die
  bij hun id passen, paren met precies de bekende velden, de financieringstabel opnieuw streng
  gecontroleerd, en datums inclusief ISO-teksten precies zoals de week shift ze geeft. Vóór een toets
  moeten bovendien alle uitvoerbare beslisconstanten (eisen, W, alfa, micro-R per R, 500, lag 4,
  basisdrempel, groepsdrempel en Holm-drempels) gelijk zijn aan die van de code.
* **Markeringen en uitslagen** zijn verzegeld en noemen hun soort, ronde, modus en de exacte SHA-256
  van het recordbestand. Een leeg, half geschreven, gekopieerd of verwisseld bestand maakt de hele
  keten ongeldig. Zo'n ronde telt als gebruikt: er volgt geen nieuwe poging, en het register moet met
  de hand (en openbaar) worden hersteld. Bestanden worden byte voor byte gelezen: de hash gaat over de
  ruwe bytes, en ongeldige UTF-8 of een BOM wordt geweigerd.
* **Duurzaam schrijven**: elk registerbestand wordt exclusief aangemaakt, alle bytes worden
  geschreven (ook bij korte schrijfacties), en bestand én map worden gesynchroniseerd (`fsync`)
  voordat er iets wordt berekend. Mislukt het schrijven van de uitslag, dan blijft de markering
  staan en is de ronde verbruikt.
* **Gepubliceerde geschiedenis**: een nieuwe ronde vastleggen kan alleen met de gepubliceerde kop
  (`eerste` of `N:sha256`). Ontbrekende of extra rondes, een lokaal opnieuw gehasht laatste record of
  een verwijderd register (dat anders weer vier rondes zou bieden) worden zo geweigerd. Alle eerdere
  records hangen via hun schakels aan die kop.
* **Wat lokaal niet te bewijzen is**: wie een record wijzigt en de hash opnieuw berekent, maakt een
  bestand dat op zichzelf klopt. Bij een eerder record breekt dan de schakel naar het volgende. Bij
  het laatste record merkt alleen de vergelijking met de **gepubliceerde** SHA-256 het op. Daarom
  vraagt het toetscommando die hash als argument. Het record en zijn hash moeten vóór de eerste
  meetellende kaars (de start) op GitHub staan. Het ontvangsttijdstip van GitHub is het externe bewijs
  van dat moment; lokale bestandstijden bewijzen niets.
* **Vastleggen** gebeurt alleen bij `now < start`. Dat wordt vlak voor het schrijven opnieuw
  gecontroleerd, voor als het genereren lang duurt. Verder moet de checkout schoon zijn. Het bestand
  wordt exclusief aangemaakt (`wx`) en nooit overschreven. Als iets wordt geweigerd voordat het record
  bestaat, is er geen ronde.
* **Toetsen** wordt geweigerd vóór het einde en bij een tweede of gelijktijdige poging. Ook bij een
  ontbrekende of ongeldige keten of een record dat afwijkt van het gepubliceerde, bij een
  repetitie-record, een vuile checkout of een andere HEAD, en bij elke afwijking in genomen, ids,
  `SCORE_RULES`, `settingsId`, score-instellingen, kosten of drempels. Pas daarna wordt de
  verbruiksmarkering exclusief aangemaakt, en pas dan worden de toetskoersen gelezen. Een crash of
  schrijffout kan dus geen tweede blik opleveren.
* Alle acht en alle 200 controles blijven in de toets, ook als de bot ze later op de bank zet of de
  leaderboard ze laat vallen. De toets leest geen leaderboard.
* Rondes die mislukken, gestopt worden, ongeldig zijn of niet te beoordelen zijn, verbruiken hun
  venster en hun 1,25%. Er is geen verlenging, geen herkansing en geen soepelere drempel.
* De keuze van de lab (`gates`, `scoreGenome`, `leaderboardOrder`, `Lab.addToHof`, `eligible`/`sync`)
  is ongewijzigd. Een test zoekt in `src/` en `bot/` naar imports van deze scripts en naar het lezen
  van register- of uitslagbestanden, ook als het pad uit losse delen wordt opgebouwd
  (`join('research', 'holdout')`, `'ronde-' + n`). De zoeker zelf wordt eerst getest op goede en
  foute voorbeelden.

## 5. Backtest, financiering en rapport

* Eén gedeelde `runBacktest`-configuratie voor de acht en de controles, zoals `genomeR()`. Eerdere
  kaarsen dienen alleen als opwarmtijd. `allowEntry` weigert elk signaal op een bar vóór de start. De
  reeks wordt afgekapt op het exclusieve einde, zodat open posities op de laatste bar sluiten. De
  week van een trade is de week van de signaalbar `candles[entryIdx - 1].t`.
* Vóór elke vaste run wordt gecontroleerd dat `spreadMult: () => 1` exact dezelfde trades geeft. Bij
  een verschil breekt de toets af.
* Volledigheid: `seriesProblem(..., 'H1')` op de hele reeks die de backtester ziet (ook de
  opwarmbars), geen enkele bar in het venster terwijl de markt dicht is, elk uur waarin `isFxOpen`
  geldt tussen start en einde, en een eerste bar precies op de start. Een ontbrekend paar, een gat of
  een extra bar bij gesloten markt geeft `niet te beoordelen`.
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
  Een ongeldige invoer ná de verbruikte blik geeft **ongeldig**.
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

## 7. Repetitie en meting — géén bewijs

> Dit deel is uitdrukkelijk **geen** onderdeel van het eindbewijs. Het test alleen de werking van de
> scripts op verzonnen gegevens en zegt niets over een echt handelsvoordeel.

* **Repetitie** (`rehearsal.ts`, standaardseed 20270115, ook in de tests): vier verzonnen paren (NEOUSD, FOXUSD, USDZED
  met omgekeerde omrekening, KAPLUM met vaste omrekening 1,25) en verzonnen H1-bars in lange trends.
  Een ontwikkelstand wordt gemaakt met de echte `scoreGenome`. Daarna volgen de echte autopilotkeuze,
  de echte controles, de echte backtester met beide varianten en dubbele spread, kosten én
  opbrengsten uit financiering, en alle tabellen. Alles staat in een nieuwe tijdelijke map met een
  eigen klok. Records en uitslagen zijn als `repetitie` gemarkeerd, met budget 0. De echte toets en
  een echte registercontrole weigeren ze. De weigeringen (te laat vastleggen, nog lopende ronde, te
  vroeg toetsen, tweede toets) worden in de test gecontroleerd. De financiering over woensdag
  (drie nachten, long en short op verschillende paren) is met de hand nagerekend in
  `tests/holdoutBacktest.test.ts`.
* **Meting** (`power.ts`): synthetische perioden van 50 weken met gemiddeld 83 trades per maand
  voor de acht, verdeeld over acht regels en zes paren. De SD is 1,13R per trade. Een gemeenschappelijke
  weekschok geeft een variantie-inflatie binnen de week van ongeveer 3 en een AR(1)-verband geeft
  ongeveer 0,16 correlatie tussen opeenvolgende weeksommen. *Variabel* kost gemiddeld 0,02R meer
  (ruis 0,05R). Een extra spread kost per trade 0,03 tot 0,09R (bij variabel ×1,2). De 200 controles
  hebben dezelfde schokken zonder voordeel, maar elke controletrade wordt afzonderlijk gemaakt, met
  een eigen regel (één van de 200), een eigen paar en een eigen week, en vier uitkomsten: vast, vast
  met dubbele spread, variabel en variabel met dubbele spread (dezelfde kostenaannames als bij de
  acht). Elke uitkomst wordt eerst één keer naar hele micro-R (BigInt) afgerond en pas daarna
  opgeteld; alle vier de sommen zijn BigInt vanaf de eerste trade. Het aantal controletrades per week (gemiddeld ongeveer
  479) volgt een normale benadering van de Poissonverdeling. Elke periode gaat door dezelfde `decide()`.
* **Kalibratie**: begin bij 2.313. Die drempel wordt aanvaard als 80 × aantal gehaald ≤ aantal
  perioden (vergeleken met BigInt). Anders gaat alleen de groepsdrempel omhoog, telkens met 0.010, op
  dezelfde perioden. Elke stap gebruikt dezelfde groepsvoorwaarde als de echte beslissing
  (`groupPassesAt`), inclusief de grens van 500 trades voor beide populaties en volledige koersen:
  een niet te beoordelen periode telt nooit als gehaald. Holm verandert niet.
* **Uitkomst van de volledige meting** (`node scripts/holdout/run.mjs power`, dus seed 20270115,
  10000 nulperioden en 2000 perioden per voordeel, Node 22.23.5, huidig model met afzonderlijke
  controletrades). Deze run is uitgevoerd door de onafhankelijke reviewer op commit `d791186`; in mijn
  eigen bouwomgeving mocht ik het commando buiten Vitest niet starten.

  | | Perioden | Gehaald | Kans |
  | --- | --- | --- | --- |
  | Geen voordeel, drempel 2.313 (begin) | 10000 | 111 | 1,11% |
  | Geen voordeel, drempel 2.313 (eind) | 10000 | 111 | 1,11% |
  | Voordeel 0,10R per trade | 2000 | 298 | 14,9% |
  | Voordeel 0,15R per trade | 2000 | 714 | 35,7% |
  | Voordeel 0,20R per trade | 2000 | 1180 | 59,0% |

  De kalibratie aanvaardt 2.313 meteen: 80 × 111 = 8880 ≤ 10000. Er is dus geen verhoging (0 stappen)
  en `GROUP_T` blijft 2.313. De kans om te halen neemt toe met het voordeel. Sinds die run zijn de
  controlesommen omgezet van exacte gehele doubles naar BigInt vanaf de eerste trade. Dezelfde
  gehele micro-R worden in dezelfde volgorde met dezelfde trekkingen opgeteld (elke deelsom bleef ver
  onder 2^53), dus de aantallen veranderen daardoor niet. Wie het controleert, draait hetzelfde
  commando opnieuw; bij een wijziging van generator of rekenwijze moet dat ook.
  In de suite draait een kleine steekproef met seed 7 (120 nulperioden en 40 per voordeel) via
  dezelfde generator en beslissing, plus exacte grensgevallen van de kalibratie.
* **Uitkomst van de repetitie** (`node scripts/holdout/run.mjs rehearsal`, seed 20270115). Deze
  cijfers zijn op de huidige code vastgezet in `tests/holdoutRehearsal.test.ts`:
  * 875 trekkingen voor de 200 controles; 0 regels met een onbekende strategie apart gezet.
  * Getelde trades van de acht: 7259 (vast) en 7248 (variabel); van de controles: 196846 en 196711.
  * Financiering van de acht: kosten USD 43063,63 en opbrengsten USD −108984,84 (vast), kosten
    USD 42345,16 en opbrengsten USD −108547,87 (variabel); 805 en 808 trades over een woensdag.
  * Alle zes weigeringen kwamen zoals verwacht: te laat vastleggen, nog lopende ronde, te vroeg
    toetsen, echt register, echte toets van een repetitie en tweede toets.
  * Uitkomst: `gehaald`. Dat zegt niets: de verzonnen koersen bestaan uit lange trends, waarop
    trendregels vanzelf winst maken. De repetitie laat alleen zien dat alle stappen werken.
* **Beperkingen**: de meting gebruikt een synthetisch model (zie §8), de repetitie verzonnen
  koersen. Geen van beide is bewijs van een handelsvoordeel.
* **Vergelijking met het voorstel**: het voorstel schatte voor 50 weken, alleen met de wekelijkse
  toets, een onderscheidend vermogen van 23–24% bij 0,10R, 51–53% bij 0,15R en 81–82% bij 0,20R.
  Daar werd 2.312 gebruikt (ongeveer 1,2511% eenzijdig). Hier wordt naar boven afgerond op 2.313,
  en er komen extra eisen bij (Newey-West, beide varianten, dubbele spread, helften, uitschieters en
  controles). De meting hierboven komt daardoor lager uit: 14,9%, 35,7% en 59,0%. Die getallen zijn
  niet direct vergelijkbaar, omdat het model en de eisen verschillen.

## 8. Wat nog niet bewezen is

* Het synthetische model is een vereenvoudiging: normale trades, één schok per week, vaste kosten
  per trade en geen regimes of dikke staarten.
* De variabele spread is een profiel (`rolloverSessionSpreadMult`) en geen gemeten uurspread van de
  broker.
* Het wekelijks archiveren van koersen tijdens het venster en een afsluiting van de botdata op de
  juiste datum horen bij latere fasen.
* Er is geen echte ronde en geen onafhankelijk bewijs van een handelsvoordeel.
