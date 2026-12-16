# Onafhankelijke holdouttoets — fase 1 (R-12B)

Dit document beschrijft de scripts in `scripts/holdout/`. Ze leggen een keuze van de lab-regels vast
vóór er één koers van de toetsperiode bestaat, en toetsen die keuze na afloop precies één keer.
Fase 1 is af: de kalender en de exacte beslissing (§1, §5, §6), de controle van de invoer (§2), de
vier commando's `record`, `test`, `rehearsal` en `power` (§3), het register met de eenmalige toets
(§4), en de repetitie en de meting (§7). De beperkingen staan in §8.

Alles werkt uitsluitend in PAPER/DEMO. Er zijn geen brokerverzoeken, geen echte orders en geen
netwerk. De tests en de repetitie gebruiken alleen verzonnen koersen en trades in tijdelijke mappen.
Er is geen echte ronde vastgelegd, getoetst of gepubliceerd, en er is niets naar een echt register
geschreven. Een echte ronde wordt pas vastgelegd en getoetst na een apart akkoord van Brent.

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

Bij het vastleggen worden drie invoerteksten gecontroleerd en wordt daaruit de keuze van een ronde
gemaakt: de acht regels en de 200 controles. Dat gebeurt in `chooseRound`
(`scripts/holdout/selection.ts`), met de kalender van §1. Die keuze zelf **schrijft niets**: geen
bestand, geen register en geen record. Ze leest ook zelf geen bestanden, geen klok en geen Git; het
commando `record` (§3, §4) leest de bestanden en schrijft het record. De toetskoersen zijn een
vierde, latere invoer: ze bestaan pas na het einde van het venster en spelen bij de keuze geen rol
(zie "Toetskoersen" hieronder).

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

* Alle drie de teksten moeten geldige JSON zijn, en de toetskoersen ook. Een sleutel die twee keer in hetzelfde object staat,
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
| Toetskoersen | 268435456 bytes (256 MiB) |
| Paren | hoogstens 64 datasets in de ontwikkeldata, 64 paren in de financiering en 64 paren in de toetskoersen |

* De commando's controleren de grootte van een bestand al vóór het lezen, en daarna nog eens op de
  gelezen bytes.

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
"not valid JSON". Elke soort reeksprobleem heeft één vaste omschrijving. Er is één uitzondering op
"geen bartijd": bij de dekkingscontrole van de toetskoersen noemt de melding één gecontroleerd paar
uit het record en één heel uur (het eerste ontbrekende uur, of het uur van een bar terwijl de markt
dicht is), en verder niets.

### Het record en de commitment

In het record staan alleen `sourceKind` (`history H1`, `live H1` of `files`) en
`data` = {aantal paren, bars, laatste bar, scorehash, commitment}. Het bronlabel zelf staat er niet
in, want het kan een rekeningnummer bevatten (`cTrader demo · <broker> <login>`).

* De **scorehash** is de SHA-256 over koersen, paren en score-instellingen, zonder brontekst. Hij
  bindt het record dus cryptografisch aan precies deze data.
* De **commitment** bindt ook de volledige `dataId`, mét brontekst. Het is een HMAC-SHA256 over de
  UTF-8-tekst van die `dataId`, met als sleutel de SHA-256 (hex) van de gekopieerde labstatus, gelezen
  als UTF-8-tekst (bij een geldig JSON-bestand zijn dat precies de bestandsbytes). Een andere bron
  geeft dus een ander record, zonder dat het label erin staat.
* Wie gemachtigd is en de privékopie van de labstatus heeft, rekent de commitment na met
  `dataCommitment(tekst van de kopie, lab.stats.dataId)` uit `scripts/holdout/protocol.ts`. Die kopie
  moet daarom **ongewijzigd en privé** bewaard blijven. Zonder de kopie valt een geraden label er niet
  mee te controleren.

### Toetskoersen (keuze A)

Pas na het einde van het venster komen de toetskoersen:
`{"pairs": {"SYMBOOL": [{t,o,h,l,c,v}, ...]}}`.

* Per paar een lijst van mogelijke H1-bars in tijdvolgorde, met precies `t, o, h, l, c, v` als
  eindige getallen, `v` minstens 0 en `t` een hele milliseconde op het uurrooster. Bars vóór de start
  dienen als opwarmtijd.
* Alleen paren uit het record, hoogstens 64. Elk paar uit het record moet een bar hebben in elk
  verwacht marktuur van het venster (§4). Een bar terwijl de markt dicht is, mag nergens, ook niet in
  de opwarmtijd.
* Een bestand dat hier niet aan voldoet, wordt geweigerd **vóórdat** de ronde als gebruikt telt (§4).
  Een ontbrekend paar, een lege lijst, een gat of een bar bij gesloten markt geeft dus geen uitslag en
  verbruikt niets.

### Wat gecontroleerd, vertrouwd en genegeerd wordt

Deze lijst is gesloten. Ze gaat over de drie invoerteksten van de keuze; wat bij de toetskoersen
wordt gecontroleerd, staat hierboven en in §4.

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

## 3. Commando's

Een echte ronde wordt pas vastgelegd en getoetst na een apart akkoord van Brent.

Deze bouw legt geen echte ronde vast en toetst er geen, schrijft niets in `research/holdout/` en
publiceert niets. Alle commando's gaan via één starter, met Node 22, vanuit de checkout:

```
node scripts/holdout/run.mjs record <lab status.json> <development data.json> <financing.json> <register folder> <eerste|N:sha256> [week shift]
node scripts/holdout/run.mjs test <register folder> <round> <published SHA-256> <test prices.json>
node scripts/holdout/run.mjs rehearsal [seed]
node scripts/holdout/run.mjs power [seed] [null periods] [periods per edge]
```

De woorden tussen `<` en `>` vul je zelf in, in deze volgorde; wat tussen `[` en `]` staat, mag weg.

* `record`: de kopie van de labstatus, de ontwikkeldata en de financieringstabel (§2), de map van het
  register, en de **gepubliceerde stand** van het register: `eerste` voor de allereerste ronde,
  anders `N:sha256`, het nummer en de gepubliceerde SHA-256 van het nieuwste record. `week shift` is
  een heel aantal weken waarmee de kalender van §1 verschuift (standaard 0). Bij succes toont het
  commando alleen de naam `ronde-N.json` en de SHA-256 van dat bestand, met de uiterste datum voor
  publicatie; nooit de map van het register.
* `test`: de map van het register, het rondenummer (1 tot en met 4), de gepubliceerde SHA-256 van
  `ronde-N.json` en het bestand met toetskoersen (§2).
* `rehearsal`: een seed (standaard 20270115) voor de repetitie op verzonnen koersen (§7).
* `power`: de meting (§7) met een seed (standaard 20270115), het aantal nulperioden (standaard 10000)
  en het aantal perioden per voordeel (standaard 2000). Elk getal heeft hoogstens negen cijfers.

**De starter** (`run.mjs`) leest de Git-stand van de checkout waarin `run.mjs` zelf staat, niet die
van de huidige map. Git-instellingen uit de omgeving (zoals `GIT_DIR` of `GIT_WORK_TREE`) negeert hij
daarbij, en als Git toch een andere checkout noemt, weigert hij. Meldingen van Git zelf toont hij
nooit. Hij bouwt met Vite SSR een **verse** bundel van alleen dat ene commando in een
nieuwe tijdelijke map, en schrijft de commit en "schoon of niet" waarvan hij bouwde in die bundel.
Daarna controleert hij dat de checkout tijdens het bouwen niet veranderde, draait de bundel met Node,
geeft de afsluitcode van het commando door en ruimt de tijdelijke map altijd weer op.

* `record` weigert een bundel die uit een vuile checkout is gebouwd, en zet de commit waarvan de
  bundel is gebouwd in het record. `test` weigert ook een vuile bundel, en daarnaast een bundel van
  een andere commit dan die in het record staat, ook als hij vanuit de juiste map wordt gestart.
  Code die niet door de starter is gebouwd, heeft geen Git-stand en wordt geweigerd.
* De starter toont alleen vaste teksten: zijn gebruiksregel bij een onbekend commando (dan leest hij
  geen Git en bouwt hij niets), `refused: the checkout changed during the build`, en
  `refused: the command could not be built` als het bouwen of het lezen van Git mislukt. Nooit een
  foutmelding of een pad.
* Elk commando is een eigen bladmodule (`*-cli.ts`) die niemand importeert. Zo'n module start alleen
  in de bundel die de starter voor dát commando bouwt; los geïmporteerd doet hij niets: geen uitvoer,
  geen afsluitcode en geen bestanden. Een repetitie kan dus nooit de argumenten van `record` of `test`
  verwerken.
* De klok komt van `Date.now()` en Git van de starter. Er zijn geen vlaggen om klok of Git te
  omzeilen. Alleen de tests geven een eigen klok, Git-stand en tijdelijke map mee. Wat lokaal niet te
  voorkomen is: wie bewust zelf een bundel bouwt met een valse ingebouwde stand. Daartegen helpt
  alleen dat de toets op een schone checkout van de vastgelegde commit met deze starter wordt
  gedraaid, controleerbaar voor anderen.
* Een weigering toont `refused:` met een vaste tekst. Een onverwachte fout toont alleen een vaste
  zin met hoogstens een Node-foutcode (zoals `ENOENT`), nooit de foutmelding zelf, een pad of
  koersen.

**Het toetscommando** doet eerst alle controles van §4. Daarna leest en controleert het het hele
bestand met toetskoersen: de vorm, de grenzen van §2 en een bar in elk verwacht marktuur van elk
paar. Pas als dat helemaal klopt, markeert het de ronde meteen als gebruikt, en pas daarna rekent
het. Een geweigerd bestand laat de ronde dus beschikbaar: na een aangevuld bestand kan de toets
alsnog. Er wordt geen prijs of pad getoond; bij een ontbrekend uur noemt de melding alleen het paar
en het eerste ontbrekende uur. Na de markering telt de ronde als gebruikt, ook als de berekening
mislukt, gestopt wordt of niet te beoordelen is.

## 4. Register en waarborgen

Een echte ronde wordt pas vastgelegd en getoetst na een apart akkoord van Brent.

* **Twee aparte dingen**: het echte register is `research/holdout/ronde-N.json` in de gepubliceerde
  repository, met naast elk record `ronde-N.verbruikt` (de ene blik) en `ronde-N.uitslag.json`. In
  deze bouw is er geen enkel echt registerbestand gemaakt. De code-checkout is iets anders: de toets
  draait vanuit een schone checkout van de vastgelegde commit en krijgt het register als aparte map.
  De commando's starten alleen via de starter van §3.
* **Canonieke codering**: JSON met sleutels gesorteerd op UTF-16-code-eenheden, zonder witruimte en
  met getallen in de kortste JavaScript-vorm (-0 als 0). Alleen eindige getallen zijn toegestaan. Het
  bestand bestaat uit die UTF-8-bytes plus één regeleinde. Het veld `sha256` in een bestand dekt de
  canonieke bytes van alles behalve zichzelf. `previousSha256` is iets anders: de SHA-256 van de
  bestandsbytes van het vorige record; voor ronde 1 zijn dat 64 nullen. Bij het lezen worden de
  canonieke vorm én de eigen hash gecontroleerd.
* **De keten** wordt geheel gecontroleerd: nummers 1..N zonder gaten (hoogstens 4) en de schakels.
  De datums moeten zijn wat de week shift geeft, de vensters mogen niet overlappen, het budget moet
  kloppen (0, 125, 250 en 375 honderdsten van een procent al gebruikt) en de soort moet kloppen
  (`echt` of `repetitie`). Een eerdere ronde moet verbruikt zijn voordat er een nieuwe komt. Een
  uitslag zonder verbruiksmarkering en onbekende `ronde-`-bestanden worden geweigerd.
* **Schema**: elk record wordt volledig gecontroleerd: precies de bekende sleutels, `selectie-1`,
  explore, H1, de seed van T, 200 tot 100000 trekkingen, 8 verschillende regels en 200 controles die
  bij hun id passen, paren met precies de bekende velden, de verwachte markturen per paar, de
  financieringstabel opnieuw streng gecontroleerd, en datums inclusief ISO-teksten precies zoals de
  week shift ze geeft.
* **Markeringen en uitslagen** zijn verzegeld en noemen hun soort, ronde, modus en de exacte SHA-256
  van het recordbestand. Een leeg, half geschreven, gekopieerd of verwisseld bestand maakt de hele
  keten ongeldig. Zo'n ronde telt als gebruikt: er volgt geen nieuwe poging, en het register moet met
  de hand (en openbaar) worden hersteld. Bestanden worden byte voor byte gelezen: de hash gaat over de
  ruwe bytes, en ongeldige UTF-8 of een BOM wordt geweigerd.
* **Duurzaam schrijven**: elk registerbestand wordt exclusief aangemaakt en nooit overschreven, alle
  bytes worden geschreven (ook bij korte schrijfacties), en bestand én map worden gesynchroniseerd
  (`fsync`) voordat er iets wordt berekend. Mislukt het schrijven van de uitslag, dan blijft de
  markering staan en is de ronde verbruikt.
* **Gepubliceerde geschiedenis**: een nieuwe ronde vastleggen kan alleen met de gepubliceerde kop
  (`eerste` of `N:sha256`). Ontbrekende of extra rondes, een lokaal opnieuw gehasht laatste record of
  een verwijderd register (dat anders weer vier rondes zou bieden) worden zo geweigerd. Alle eerdere
  records hangen via hun schakels aan die kop.
* **Wat lokaal niet te bewijzen is**: wie een record wijzigt en de hash opnieuw berekent, maakt een
  bestand dat op zichzelf klopt. Bij een eerder record breekt dan de schakel naar het volgende. Bij
  het laatste record merkt alleen de vergelijking met de **gepubliceerde** SHA-256 het op. Daarom
  vraagt het toetscommando die hash als argument. Het record en zijn hash moeten vóór de eerste
  meetellende kaars (de start) op GitHub staan. Het ontvangsttijdstip van GitHub is het externe bewijs
  van dat moment. Lokale bestandstijden of een opnieuw berekende hash bewijzen dat niet.

### Vastleggen

* Een ronde wordt alleen vastgelegd als T ≤ nu < start. Vóór T kan het niet, omdat de ontwikkeldata
  en de financieringstabel tot en met T compleet moeten zijn. Vanaf de start kan het niet meer, omdat
  er dan al meetellende kaarsen bestaan.
* De eerste klokmeting controleert beide grenzen, vóór Git, het register of de keuze. Vlak voor het
  schrijven wordt de klok opnieuw gecontroleerd op de start, voor als het genereren lang duurt.
* Verder moet de bundel uit een schone checkout komen; de commit komt in het record. De grootte van
  de invoerbestanden wordt al vóór het lezen gecontroleerd (§2).
* Het bestand `ronde-N.json` wordt exclusief aangemaakt en nooit overschreven. Als iets wordt
  geweigerd voordat het record bestaat, is er geen ronde. Bij succes toont het commando alleen die
  vaste bestandsnaam en de SHA-256, nooit de map van het register. Elke weigering is een vaste tekst
  (§2 "Foutmeldingen"); een onverwachte fout toont een vaste zin met hoogstens een Node-foutcode.

### De eenmalige toets, in deze volgorde

1. **Alle controles vooraf**: het register en de keten, het record, de gepubliceerde SHA-256, dat het
   de nieuwste nog ongebruikte ronde is, de soort (`echt` of `repetitie`), een schone checkout van de
   vastgelegde commit, dat het venster voorbij is, en dat de bevroren regels en identiteiten,
   `SCORE_RULES`, de score-instellingen, de kosten, de beslisregels en drempels en de opnieuw
   berekende verwachte markturen gelijk zijn aan die van de code.
2. **Het hele koersbestand**: de grootte vóór het lezen (hoogstens 256 MiB), strikte JSON zonder
   dubbele sleutels, alleen paren uit het record en hoogstens 64, en per paar een lijst van mogelijke
   bars in volgorde met precies `t, o, h, l, c, v`, eindige getallen, een volume van minstens 0 en
   tijden in hele milliseconden op het uurrooster. Eerst wordt de vorm van elke reeks gecontroleerd,
   daarna de dekking. Een ontbrekend paar, een lege lijst, een gat of een bar bij gesloten markt wordt
   geweigerd, ook een bar bij gesloten markt in de opwarmtijd. De melding noemt dan alleen het paar en
   het eerste ontbrekende uur, of het uur van de bar bij gesloten markt; nooit een aantal, een prijs
   of een pad.
3. **De markering**: meteen daarna wordt `ronde-N.verbruikt` exclusief aangemaakt en duurzaam
   geschreven, nog vóór er iets wordt berekend.
4. **De berekening** en de uitslag.

Een weigering vóór de markering geeft geen uitslag en verbruikt niets. Een markering betekent dat
de ronde gebruikt is, ook als de berekening daarna mislukt of onderbroken wordt, de uitslag
`ongeldig` is (een fout in de berekening, met alleen een tekst uit een vaste lijst) of `niet te
beoordelen` (minder dan 500 trades). Elke zo gebruikte echte ronde kost haar venster en 1,25%. Er is
geen verlenging, geen herkansing en geen soepelere drempel.

### Verwachte markturen (keuze A)

* Gerekend in New Yorkse tijd is elk uur waarin de markt open is, van zondag 17:00 (inclusief) tot
  vrijdag 17:00 (exclusief), een verwacht uur. Daarvoor moet elk paar een bar hebben.
* Er zijn twee vaste uitzonderingen per jaar: van 24 december 12:00 tot 25 december 17:00 en van
  31 december 12:00 tot 1 januari 17:00. In de uren daarvan waarin de markt anders open zou zijn,
  mag een bar staan, maar hoeft niet; een bar die er staat, wordt gebruikt. Een bar terwijl de markt
  gewoon dicht is, blijft verboden.
* In het standaardvenster raakt dat vrijdag 24 en vrijdag 31 december 2027 van 12:00 tot 17:00. Er
  blijven 5990 verwachte uren per paar over.
* Vóór het venster zet het record per paar de regel `FX-NY-1700-v1`, de sluitingen die het venster
  raken en het verwachte aantal uren vast. De toets weigert als dat niet meer klopt met de code.

### Verder

* Alle acht en alle 200 controles blijven in de toets, ook als de bot ze later op de bank zet of de
  leaderboard ze laat vallen. De toets leest geen leaderboard.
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
* Volledigheid (keuze A): het koersbestand wordt helemaal gecontroleerd vóórdat de ronde als gebruikt
  telt. Elk paar heeft in elk verwacht marktuur een geldige H1-bar, in tijdvolgorde. Verwacht is elk
  open uur, behalve elk jaar 24 en 31 december van 12:00 tot 17:00 de volgende dag (New Yorkse tijd);
  een bar in die sluitingen mag, maar hoeft niet. Een bar terwijl de markt dicht is, mag nooit, ook
  niet in de opwarmperiode. Een onvolledig bestand wordt geweigerd; de melding noemt alleen het paar
  en het eerste uur zonder bar, of bij een verboden bar het uur van die bar (§4). Na de markering controleert de backtester de dekking opnieuw met de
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
* In de eenmalige toets komen onvolledige koersen niet tot hier: het toetscommando weigert een
  onvolledig koersbestand al vóór de markering (§4). Zo'n geweigerd bestand geeft geen uitkomst en
  verbruikt niets. Daar geeft dus alleen de grens van 500 trades **niet te beoordelen**. Na de
  markering komt **ongeldig** alleen voort uit een fout in de berekening, met een tekst uit een vaste
  lijst.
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
> scripts op verzonnen gegevens en zegt niets over een echt handelsvoordeel. Synthetische uitkomsten
> zijn geen onafhankelijk bewijs.

* **Repetitie** (`rehearsal.ts`, standaardseed 20270115, ook in de tests): vier verzonnen paren
  (NEOUSD, FOXUSD, USDZED met omgekeerde omrekening, KAPLUM met vaste omrekening 1,25) en verzonnen
  H1-bars in lange trends. De ontwikkelstand wordt gemaakt met de echte `scoreGenome`, en de ranglijst
  wordt gevuld zoals `Lab.addToHof` dat doet (geen tweelingen, een grens per familie), in de volgorde
  van trekken. De opgeslagen `maxDeployments` is de standaard van de bot, **3**; de ranglijst heeft dus
  hoogstens H = max(12, 3 × 3) = **12** regels. Een terugval naar de bovengrens 12 van de bot was niet
  nodig: met deze ranglijst kiest de autopilot acht regels, en de ranglijst doorstaat de gewone
  controle van §2. Daarna volgen de echte autopilotkeuze, de echte controles, de echte backtester
  op alle vier de paren met beide varianten en dubbele spread, kosten én opbrengsten uit
  financiering, trades over een woensdag (drie nachten), en alle tabellen. Alles staat in een nieuwe
  tijdelijke map met een eigen klok, die na afloop wordt verwijderd. Records en uitslagen zijn als
  `repetitie` gemarkeerd, met budget 0. De financiering over woensdag (long en short op
  verschillende paren) is met de hand nagerekend in `tests/holdoutBacktest.test.ts`.
* **Weigeringen in de repetitie**, in deze volgorde en met deze vaste teksten:
  1. vastleggen bij de start: `too late: the window has started`;
  2. vastleggen terwijl ronde 1 loopt: `round 1 is still going on`;
  3. toetsen vóór het einde: `too early: the window has not ended`;
  4. het repetitieregister lezen als echt register: `register: round 1 is a rehearsal (repetitie) record`;
  5. een echte toets van de repetitieronde: `register: round 1 is a rehearsal (repetitie) record`;
  6. toetskoersen met een paar dat niet in het record staat: `test prices: a pair that is not in the record`;
  7. toetskoersen zonder de bar van NEOUSD in het eerste verwachte uur:
     `test prices: NEOUSD: no bar at 2027-01-31T22:00:00.000Z`;
  8. een tweede toets na de geslaagde toets: `this round was tested already`.

  De weigeringen 6 en 7 komen uit de controle van het koersbestand vóór de markering. Daarna toetst
  het volledige, ongewijzigde koersbestand dezelfde ronde 1 in dezelfde tijdelijke map gewoon, met
  een uitkomst en alle tabellen. Pas daarna volgt weigering 8.
* **Uitkomst van de repetitie** (`node scripts/holdout/run.mjs rehearsal`, seed 20270115). Deze
  cijfers zijn op de huidige code in één run gemaakt en vastgezet in `tests/holdoutRehearsal.test.ts`:
  * 875 trekkingen voor de 200 controles; 0 regels met een onbekende strategie apart gezet.
  * Getelde trades van de acht: 6513 (vast) en 6504 (variabel); van de controles: 196846 en 196711.
  * Financiering van de acht: kosten USD 36590,90 en opbrengsten USD −94867,03 (vast), kosten
    USD 36001,57 en opbrengsten USD −94568,27 (variabel); 659 en 661 trades over een woensdag.
  * Uitkomst: `niet gehaald`.

  Zo staan ze in de test (vast, dan variabel; bedragen in USD op centen afgerond):

  ```
  outcome: 'niet gehaald', draws: 875, excluded: 0, n8: [6513, 6504], nC: [196846, 196711],
  cost: [36590.9, 36001.57], credit: [-94867.03, -94568.27], wednesday: [659, 661]
  ```

  De uitkomst zegt niets over een handelsvoordeel. De verzonnen koersen bestaan uit lange trends met
  willekeurige richting; of trendregels daarop winnen of verliezen, hangt alleen af van die verzonnen
  trends. De repetitie laat alleen zien dat alle stappen werken.
* **Meting** (`power.ts`): synthetische perioden van 50 weken met gemiddeld 83 trades per maand
  voor de acht, verdeeld over acht regels en zes paren. De SD is 1,13R per trade. Een gemeenschappelijke
  weekschok geeft een variantie-inflatie binnen de week van ongeveer 3 en een AR(1)-verband geeft
  ongeveer 0,16 correlatie tussen opeenvolgende weeksommen. *Variabel* kost gemiddeld 0,02R meer
  (ruis 0,05R). Een extra spread kost per trade 0,03 tot 0,09R (bij variabel ×1,2). De 200 controles
  hebben dezelfde schokken zonder voordeel, maar elke controletrade wordt afzonderlijk gemaakt, met
  een eigen regel (één van de 200), een eigen paar en een eigen week, en vier uitkomsten: vast, vast
  met dubbele spread, variabel en variabel met dubbele spread (dezelfde kostenaannames als bij de
  acht). Elke uitkomst wordt eerst één keer naar hele micro-R (BigInt) afgerond en pas daarna
  opgeteld; alle vier de sommen zijn BigInt vanaf de eerste trade. Het aantal controletrades per week
  (gemiddeld ongeveer 479) volgt een normale benadering van de Poissonverdeling. Elke periode gaat
  door dezelfde `decide()`. Afronding voor de weergave verandert nooit een beslissing.
* **Kalibratie**: begin bij 2.313. Die drempel wordt aanvaard als 80 × aantal gehaald ≤ aantal
  perioden (vergeleken met BigInt). Anders gaat alleen de groepsdrempel omhoog, telkens met 0.010, op
  dezelfde perioden. Elke stap gebruikt dezelfde groepsvoorwaarde als de echte beslissing
  (`groupPassesAt`), inclusief de grens van 500 trades voor beide populaties en volledige koersen:
  een niet te beoordelen periode telt nooit als gehaald. Holm verandert niet.
* **Uitkomst van de volledige meting** (`node scripts/holdout/run.mjs power`, dus seed 20270115,
  10000 nulperioden en 2000 perioden per voordeel, Node 22.23.5). Deze run is uitgevoerd door de
  onafhankelijke reviewer van R-12B ronde 2 op commit `3b41cbf`; die run telde de controles al met
  BigInt. De bouwer van deze stap mocht het commando buiten Vitest niet starten.

  | | Perioden | Gehaald | Kans |
  | --- | --- | --- | --- |
  | Geen voordeel, drempel 2.313 (begin) | 10000 | 111 | 1,11% |
  | Geen voordeel, drempel 2.313 (eind) | 10000 | 111 | 1,11% |
  | Voordeel 0,10R per trade | 2000 | 298 | 14,9% |
  | Voordeel 0,15R per trade | 2000 | 714 | 35,7% |
  | Voordeel 0,20R per trade | 2000 | 1180 | 59,0% |

  De kalibratie aanvaardt 2.313 meteen: 80 × 111 = 8880 ≤ 10000. Er is dus geen verhoging (0 stappen)
  en `GROUP_T` en `BASE_GROUP_T` blijven 2.313. De kans om te halen neemt toe met het voordeel.
* **Waarom die meting nog geldt**: de meting gebruikt alleen `power.ts`, `decision.ts`,
  `src/core/rng.ts` en uit `protocol.ts` alleen `holmThresholds`, `studentCdf`, `tQuantile`,
  `thresholdP`, `pString`, `MIN_TRADES`, `WEEKS`, `PLACES` en `BASE_GROUP_T`. Die zijn byte voor byte
  gelijk aan commit `3b41cbf`. Het commando `power` kreeg alleen een vaste foutmelding erbij. Dezelfde
  seed geeft dus dezelfde perioden, dezelfde beslissingen en dezelfde aantallen. Wie het controleert,
  draait hetzelfde commando opnieuw; bij een wijziging van generator of rekenwijze moet dat ook.
* In de suite draait een kleine steekproef met seed 7 (120 nulperioden en 40 per voordeel) via
  dezelfde generator en beslissing, plus exacte grensgevallen van de kalibratie.
* **Beperkingen**: de meting gebruikt een synthetisch model (zie §8), de repetitie verzonnen
  koersen. Geen van beide is bewijs van een handelsvoordeel.
* **Vergelijking met het voorstel**: het voorstel schatte voor 50 weken, alleen met de wekelijkse
  toets, een onderscheidend vermogen van 23–24% bij 0,10R, 51–53% bij 0,15R en 81–82% bij 0,20R.
  Daar werd 2.312 gebruikt (ongeveer 1,2511% eenzijdig). Hier wordt naar boven afgerond op 2.313,
  en de volledige beslissing stelt extra eisen (Newey-West, beide varianten, dubbele spread, helften,
  uitschieters en controles). Ook het model verschilt: hier met een gemeenschappelijke weekschok,
  samenhang tussen weken en afzonderlijke controletrades. De meting hierboven komt daardoor lager
  uit: 14,9%, 35,7% en 59,0%. Die getallen zijn niet direct vergelijkbaar, omdat het model en de
  eisen verschillen.

## 8. Wat nog niet bewezen is

Een echte ronde wordt pas vastgelegd en getoetst na een apart akkoord van Brent.

* Het synthetische model is een vereenvoudiging: normale trades, één schok per week, vaste kosten
  per trade en geen regimes of dikke staarten.
* De variabele spread is een profiel (`rolloverSessionSpreadMult`) en geen gemeten uurspread van de
  broker.
* Het wekelijks archiveren van koersen tijdens het venster en een afsluiting van de botdata op de
  juiste datum horen bij latere fasen.
* De controles van §2 tonen dat de gekopieerde labstatus in zichzelf klopt: scores, ranglijst,
  identiteit en keuze passen bij elkaar. Ze bewijzen niet dat de kopie echt en ongewijzigd van de bot
  komt (zie §2, "Vertrouwd").
* Een echt koersbestand dat een verwacht uur mist buiten de twee vaste sluitingen van §4, ook op een
  andere feestdag van de broker, wordt geweigerd tot het compleet is. Achteraf komt er geen
  uitzondering bij.
* Er is geen echte ronde en geen onafhankelijk bewijs van een handelsvoordeel.
