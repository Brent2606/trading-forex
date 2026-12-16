# Holdout-afsluiting van de labdata (R-12C, variant A)

Dit document legt uit hoe de bot de ontwikkeldata van het lab bij de afsluiting T vastlegt en het lab
daarop houdt tot de hervatting S. Alles gebeurt in PAPER/DEMO: de bot plaatst geen echte orders. De
code voor handel, signalen, scoreberekening, risicolimieten, broker, opslag en deployment is niet
veranderd. Wel kan de andere labdata in **vast** tot andere scores leiden, dus tot andere gesimuleerde
keuzes van de autopilot, die gewoon in de opgeslagen staat terechtkomen (zie "Zes toestanden"). Deze uitleg geeft zelf geen toestemming voor welke handeling op de server dan ook.

Code: `src/core/labCutoff.ts` (rekenwerk zonder bestanden of klok), `bot/labFreeze.ts` (coördinator en
bestand) en een kleine aansluiting in `bot/main.ts`. Tests: `tests/labCutoff.test.ts` en
`tests/labFreeze.test.ts`, met verzonnen koersen.

## T, S en de laatste bar

T is de grens van de **data**, niet een belofte over het tijdstip waarop de export wordt gemaakt.

| Moment | New York | UTC | Nederland |
| --- | --- | --- | --- |
| T (afsluiting) | vrijdag 15 januari 2027 17:00 | 22:00 | 23:00 |
| laatste bar | vrijdag 16:00–17:00 | 21:00–22:00 | 22:00–23:00 |
| S (hervatting, begin testvenster) | zondag 31 januari 2027 17:00 | 22:00 | 23:00 |

Bron: `src/core/labCutoff.ts:17–19`, gelijk aan `calendar(0)` in `scripts/holdout/protocol.ts:257`
(getest in `tests/labCutoff.test.ts:57–100`). De laatste bar is de laatste volledig gesloten H1-bar en
sluit precies op T. `finalBarStart(T)` (`labCutoff.ts:28–32`) neemt het uur vóór T en gaat terug zolang
de markt dicht is; `cutAtT` (`labCutoff.ts:35–37`) houdt alleen bars die op of vóór die start beginnen.

De gewone cTrader- en marktreeksen gaan door `marketDatasets`, die de nieuwste bar weglaat omdat die nog
kan vormen (`src/core/datasets.ts:41`). De export gebruikt die regel niet: op zaterdag is de nieuwste bar
van de broker de gesloten vrijdagbar, en die blijft erin. Alles wat later begint (zoals de bar van zondag
17:00 New York) wordt weggeknipt.

## Waarom de koersgeschiedenis op of na T opgehaald moet zijn

`ResearchTracker.load` (`bot/labFreeze.ts:51–73`) noteert vlak vóór elke lading het tijdstip en het label
van de markt. Alleen een lading die bars oplevert én bij afloop nog hetzelfde label heeft, wordt de nieuwe
notitie. Een lading met bars onder een gewijzigd label wist de notitie. Een mislukte, lege of nog lopende
lading laat de vorige notitie staan.

`findOrCreate` (`labFreeze.ts:368–453`) kijkt eerst of er al een export op schijf staat; zo ja, dan
**leest** de bot die (ook zonder nieuwe lading en zonder schrijfrecht). Pas als er geen export is, is
voor het **maken** ervan een kwalificerende lading nodig: begonnen op of na T en vóór S, op de
geïnstalleerde cTrader-markt, met bars, onder hetzelfde label als nu, en een volledige kandidaat
(`buildCandidate`, `labCutoff.ts:148`; controles in `labCutoff.ts:71–116`): een niet-leeg label op één
regel; 1 tot 64 bekende paren zonder dubbele, in de volgorde van de paarlijst; voor elk paar
koersgeschiedenis met geldige tijden; na het afknippen per paar minstens 3000 bars, eindigend op de
laatste bar, met eindige prijzen en volume (niet negatief) en een geldige H1-reeks; een omrekening naar
dollars die uit de data zelf te maken is; en een tekst van hoogstens 268.435.456 bytes. Valt een
kandidaat af, of mislukt het voorbereiden, dan is er nog niets gemaakt: de toestand blijft **zoekt** en
een latere verversing probeert opnieuw (`labFreeze.ts:382–389`). Een lading die vóór T begon telt nooit, ook als ze pas na T klaar is: ze kan de
vrijdagbar nog onaf hebben opgehaald.

## Kansen op een eerste kwalificerende lading

Er is geen aparte timer op T. Drie kansen, geen ervan gegarandeerd:

1. **De dagelijkse herlaadbeurt**: na een geslaagde lading plant de bot de volgende 24 uur later
   (`bot/main.ts:543–561`).
2. **De zaterdagtaak om 06:00 UTC** (`deploy/cron.neonfx:5`, `deploy/neonfx-history:4–6`): die downloadt
   geschiedenisbestanden en herstart de bot alleen als downloaden, kopiëren en het wijzigen van de
   eigenaar alle drie lukken. De herstart geeft een nieuwe kans; de gedownloade bestanden zelf zijn niet
   de cTrader-lading die telt.
3. **Een herstart** om een andere reden: na installatie van cTrader start de bot een lading
   (`main.ts:585–599`).

Na een mislukte lading (`bot/feed.ts:226–228`): verbonden na 15 minuten, daarna steeds dubbel zo lang tot
hoogstens 4 uur; zonder verbinding elke 15 minuten. Na een lading met nul bars wacht de bot een dag. De
gewone verversing elke 30 minuten (`main.ts:790`) is alleen een moment om opnieuw te kiezen, geen nieuwe
download.

## Wat T wel en niet garandeert

- T begrenst de bars in de export en de scores die daarop worden berekend.
- In **zoekt** werkt het lab op gewone data. Komt de eerste kwalificerende lading pas na de opening op
  zondag, dan kan het zoeken in zeldzame gevallen al bars van na T hebben gebruikt. Kandidaten die dan
  gevonden zijn, kunnen op het bord blijven meedingen en worden op de export opnieuw gescoord. Oude
  scores zijn niet meer bruikbaar zodra de data-identiteit verandert (`src/core/lab.ts:478–550`,
  hertests vanaf `lab.ts:639`).
- Het testvenster begint pas op S. Geen bar van het testvenster zit in de export of in een geaccepteerde
  kopie.
- Na een herstart controleert de bot de bytes en de bron, maar dat bewijst niet los wanneer de data is
  opgehaald. De herkomst steunt erop dat de bot het bestand zelf in zijn vertrouwde, private map maakte.

## Zes toestanden

Bij elke verversing beslist `LabFreeze` (`labFreeze.ts:199–275`) met een verse klokwaarde, in deze
volgorde:

| Toestand | Wanneer | Wat het lab krijgt |
| --- | --- | --- |
| **wacht** | vóór T | gewone data |
| **voorbij** | op of na S | gewone data |
| **uit** | tussen T en S, maar geen cTrader geïnstalleerd of tijdvak niet H1 | gewone data |
| **ongeldig** | tussen T en S, na een vastgehouden fout | gewone data; reden in de status |
| **vast** | tussen T en S, geverifieerde export | de vastgelegde export |
| **zoekt** | anders | gewone data; volgende verversing opnieuw |

Alleen **vast** vervangt de gewone keuze. In de andere toestanden krijgt het lab precies wat
`chooseLabData` kiest (`bot/labData.ts:40–65`): eerst de lange cTrader-geschiedenis zodra die klaar is,
anders de koersbestanden, de kortere live-reeks of de simulator. Met cTrader geïnstalleerd (of zonder
prijzen) is alles behalve die lange geschiedenis voorlopig; op voorlopige data en zolang er hertests
wachten, kiest of vervangt de autopilot niets. In **vast** krijgt het lab de paren van de export, soort
`real`, niet voorlopig. Scores worden onbruikbaar zodra de gecombineerde identiteit van data en
instellingen verandert (`src/core/lab.ts:486–519`); dan scoort het lab, zolang het draait, eerst de
wachtende regels opnieuw voordat het verder zoekt. Is de identiteit bij de overgang naar vast gelijk
(bijvoorbeeld gewone cTrader-geschiedenis met precies dezelfde paren, bars en bron), dan hoeft er niets
opnieuw; alleen een andere weergavetekst geeft geen nieuwe scoring.

**uit** is iets anders dan het lab uitzetten: het lab draait gewoon op gewone data. **ongeldig** blijft in
dit proces staan (`labFreeze.ts:218`), behalve dat wacht, voorbij en uit voorgaan. Een herstart maakt een
nieuwe coördinator die een bestaande export opnieuw controleert bij een verversing tussen T en S met
cTrader geïnstalleerd en H1; dat kan herstel geven, maar herstel is niet gegarandeerd (een ongeldig bestand blijft ongeldig).

De autopilot werkt in alle toestanden gewoon door. In **vast** kunnen zijn op het lab gebaseerde keuzes
(ontplooien, wisselen, degraderen, lessen controleren) anders uitvallen dan zonder afsluiting. Die keuzes
blijven ook na S gelden; dat is het aanvaarde effect van variant A.

## Lab uitzetten, gezondheid en de grens S

Het lab kan uit met `NEONFX_LAB=off` (`main.ts:438`, `main.ts:539`, `src/core/labHost.ts`). Dan stoppen het
zoeken en het afwerken van wachtende hertests; verversingen, het maken en controleren van de export en de
toestanden gaan door. Wachtende hertests worden alleen afgewerkt terwijl het lab draait.

In **vast** loopt de nieuwste bar niet mee. De gezondheidscontrole waarschuwt dan dat de nieuwste bar oud
is zodra die, gemeten vanaf zijn tijdstempel, minstens vijf dagen oud is (`src/core/health.ts:45`,
`117–128`). Dat is verwacht. Een belangrijkere labdata-melding gaat voor: voorlopige data, geen
geschiedenis, wachtende hertests of een mislukte lading.

Voor de grens S wordt één keer, vóór de eerste verversing, een timer gezet (`main.ts:537`;
`scheduleAt`, `labCutoff.ts:237`). Die draait bij de eerste gelegenheid van de event-loop op of na S,
niet gegarandeerd precies op S. `boundary` (`labFreeze.ts:231–234`): stond het lab op vast, dan volgt
een verversing en krijgt het lab zijn gewone data terug; anders noteert de bot alleen **voorbij**,
zonder databericht. Start de bot al op of na S, dan regelt de eerste verversing dat. Een schrijfactie
die vóór S begon, mag na S afmaken, maar de export wordt dan niet meer toegepast.

## /status en logregels

`/status` (`main.ts:866`, `924–948`) toont onder `lab.cutoff` (`labFreeze.ts:236–247`):

- `state`: een van de zes toestanden; `decidedAt`: ISO-tijd van de laatste beslissing;
- `t`, `resume`, `finalBar`: ISO-tijden van T, S en het **begin** van de laatste bar;
- `export`: `{file, sha256, pairs, bars}` (bestandsnaam, SHA-256 van de bytes, aantal paren, totaal
  aantal bars van alle paren samen) of `null`. Het blijft `null` tot in dít proces een geldige export
  gevonden of geschreven is, en blijft daarna gevuld, ook in ongeldig of voorbij. Het bewijst dus niet
  wat het lab nu gebruikt;
- `reason`: leeg, of een vaste Nederlandse uitleg.

Deze velden en de nieuwe logregels (één per toestandswissel) tonen nooit de bron, het account, prijzen of
een volledig pad.

Het bestaande veld `lab.data` is de weergavetekst. In **vast** is dat de vaste tekst
`koersgeschiedenis H1 tot de afsluiting`; de data is echt en niet voorlopig, en `lab.dataId` bevat de
bron van de export, met het marktlabel dat bij de laatste geslaagde toepassing is geverifieerd. In de
andere toestanden volgen `lab.data` en `lab.dataId` de gewone keuze. Bij gewone brokergeschiedenis of een
live-reeks staat daar het label van de geïnstalleerde markt in (`bot/labData.ts:43–64`); dat kan
accountinformatie bevatten. Bij cTrader is dat zo (`bot/ctrader.ts:478–479`); het OANDA-label is
algemeen, zonder account (`bot/oanda.ts:121`). Een geverifieerde export bij het opstarten kan het label
eerder in `lab.dataId` zichtbaar maken dan de gewone keuze zou doen (die toont bijvoorbeeld bestanden of
geen data zolang de geschiedenis niet klaar is); gewone, klare cTrader-geschiedenis toont hetzelfde soort
bron. Het label staat ook in de bestaande brokervelden (`bot/ctrader.ts:478–479`); het feedlabel kan
onder een wachtstand een pauzemelding zijn. Na een interne herverbinding kan de laatst geverifieerde bron
blijven staan tot de volgende verversing. Is die vóór S, met cTrader geïnstalleerd en H1 (zie de
volgorde van de toestanden), dan wijst ze een gewijzigd label af (`labFreeze.ts:215–222`, `281–296`) en
zet ongeldig vast. Status, dashboard, meldingen, logs en opgeslagen staat zijn dus niet in het geheel vrij
van accountinformatie.

## Het exportbestand

Plek: `<datamap>/holdout/lab-afsluiting-2027-01-15.json`. Een ontbrekende holdoutmap wordt gemaakt met
rechten 0700, het bestand met 0600. Inhoud: precies `exportText` (`labCutoff.ts:122`), canonieke JSON in
UTF-8 zonder BOM of witruimte, met `source` (de bron) en `datasets` (de paren). Per paar: `symbol`
(het valutapaar), `pip` (de grootte van één pip), `spreadPips` (de spread in pips), `conv` (de omrekening
van de winst naar dollars: `one` als dollar de tweede munt is, `inverse` als dollar de eerste munt is,
anders `const` met een vaste factor `k`, berekend uit de slotkoers van de nieuwste bar in de export zelf;
`src/core/datasets.ts:7–11`) en `candles` (de bars). Per bar: `t` (begin van het uur, milliseconden UTC),
`o`, `h`, `l`, `c` (openings-, hoogste, laagste en slotkoers) en `v` (het tickvolume).

De bron bestaat uit een vaste aanduiding voor H1-koersgeschiedenis, gevolgd door het label van de broker. Dat label kan het demo-accountnummer of het
reserve-account-ID bevatten. **Het bestand zelf bevat dus het accountlabel en wordt nooit gepubliceerd,
afgedrukt of getoond.** Het bestand met de hand verwijderen of vervangen wordt niet ondersteund. De datamap
en de holdoutmap zijn vertrouwde, private opslag van de bot; gelijktijdige vijandige vervanging van die
mappen valt buiten de garantie.

Schrijven (`labFreeze.ts:368–453`): vlak vóór het maken van de map en vlak vóór het openen vraagt de bot
of hij de datamap bezit en niet in de wacht staat (`main.ts:515`), en leest daarna de klok. Op of na S
maakt hij niets (voorbij). Weigering op die momenten, of een map of bestand dat niet aangemaakt kan worden
om een andere reden dan dat het al bestaat, maakt niets en blijft zoekt, zodat een latere verversing
opnieuw probeert; die mag een lege map hergebruiken. Een bestaande map of export die niet privé of niet
geldig is, zet wel ongeldig vast. Daarna opent hij exclusief (`O_EXCL`, zonder links te volgen), schrijft tot alle
bytes erin staan, controleert vóór elke schrijfactie en fsync opnieuw het eigenaarschap, synchroniseert
bestand, holdoutmap en datamap, en leest het bestand terug en vergelijkt byte voor byte. Gaat er na het
openen iets mis, dan blijft het bestand staan zoals het is en wordt **ongeldig** vastgezet. De bot
overschrijft, kort in, hernoemt of verwijdert een export nooit.

Lezen (`readFile`, `labFreeze.ts:300–336`; `readExport`, `labCutoff.ts:185`): alleen een gewoon bestand,
zonder links of blokkeren, van deze gebruiker, zonder groeps- of anderenrechten, hoogstens
268.435.456 bytes, en byte voor byte de canonieke tekst met de verwachte bron en paren.

Na de eerste verificatie houdt de bot de selectie in het geheugen vast. Latere verversingen vóór S, met
cTrader geïnstalleerd en H1 (anders gaat een andere toestand voor), controleren
alleen metadata van map en bestand (type, eigenaar, rechten, dev, ino, grootte, mtime) en de verwachte
bron en paren, zonder de inhoud opnieuw te lezen. Een herschrijving op dezelfde inode, met dezelfde
grootte en een teruggezette mtime, valt daardoor in het proces niet op. **Vergelijk daarom altijd, vóór
iemand buiten de bot op het bestand vertrouwt, de SHA-256 van de originele bytes met
`lab.cutoff.export.sha256`.** Dat is iets anders dan `lab.dataId`.

Back-ups: de dagelijkse `deploy/neonfx-backup` archiveert de datamap behalve `data/history`, dus ook de
export. De vertrouwelijkheid hangt af van de rechten van de back-upmap en de archieven op de host. Die
controleren, of een apart goedgekeurde uitsluiting, is een voorwaarde voor de apart goedgekeurde
deployment; dit hoort niet bij deze bouw.

## Handmatige, private kopie: vijf stappen

De afsluiting maakt geen automatische kopie. De holdout heeft wel een eigen `record`-commando
(`scripts/holdout/run.mjs`). Elke stap vraagt vooraf apart akkoord van Brent.

1. **Status aflezen.** Zie privé in `/status`: `lab.cutoff.state = vast`, `lab.provisional = false` en
   `lab.retest = 0`. Noteer uit diezelfde aflezing de tijd `time` bovenaan (niet `decidedAt`) en
   `lab.cutoff.export.sha256`.
2. **Wachten op opslag.** Zie na die aflezing een geslaagde opslag van de bot. Maak pas daarna een
   goedgekeurde private kopie van de opgeslagen staat.
3. **Versheid controleren.** Controleer privé dat `savedAt` (een getal) groter is dan
   `Date.parse(time)`. Dit veronderstelt een consistente klok: `savedAt` is het grootste van de klok en
   de vorige `savedAt` + 1 (`bot/stateFile.ts:834–839`). Zijn de tijden niet betrouwbaar, zie dan nog een
   latere geslaagde opslag, maak een nieuwe goedgekeurde kopie en vergelijk het laatste `[run, saves]`-item
   van `line` (`stateFile.ts:30–36`) in beide kopieën: zelfde `run`, strikt grotere `saves`. Is `run`
   anders, begin dan opnieuw bij stap 1.
4. **SHA-256 vergelijken.** Vergelijk privé de SHA-256 van de onveranderde bytes van de export met de
   genoteerde waarde, zonder de inhoud te tonen. Overzetten van de server is hiermee niet goedgekeurd.
5. **Gecombineerde controle.** Draai privé
   `checkSnapshot(parseSnapshot(snapshotText), parseDevData(exportText), calendar(0).T)`
   (`scripts/holdout/selection.ts:64–130`, `236–294`). `checkSnapshot` neemt de standaardinstellingen
   uit `DEFAULT_LAB`, met commissie 3,5 (`src/core/lab.ts:145`), en vergelijkt hun identiteit met de
   `settingsId` in de kopie; de operator geeft zelf geen commissie op. Ook data-identiteit, aantal bars,
   laatste bar, de bekende bordregels en hun scores moeten kloppen. Alleen als deze controle slaagt,
   horen kopie en export bij elkaar. De overige voorwaarden controleert de holdout, niet de bot: minstens
   150 geteste regels, acht kiesbare regels uit minstens drie families, een geslaagde controleselectie en
   de financieringstabel (`selectEight`, `drawControls`, `chooseRound`; `src/core/autopilot.ts:246`,
   `523`, `569`; `scripts/holdout/record.ts:31`). Een goedgekeurde `record` moet nog vóór S af zijn.

Mislukt een kopie, dan mag een nieuwe goedgekeurde kopie die vervangen, maar alleen zolang de toestand
**vast** is. T met hele weken verschuiven, met een nieuwe goedgekeurde deployment, is alleen bedoeld als
vóór S geen geldige, opneembare ronde lukt.

## Alleen de parser, zonder inhoud te tonen

Los daarvan kan privé gecontroleerd worden of de holdoutparser de export leest. Dat gaat met een
eenmalige, niet-interactieve evaluatie met de TypeScript-ondersteuning die het project al heeft (Vite,
zoals `scripts/holdout/run.mjs`): laad `scripts/holdout/selection.ts`, lees de export als UTF-8-tekst en
roep `parseDevData` aan binnen een afgeschermde stap. Gooi de uitkomst weg, vang lees- en parsefouten op
zonder de fout te tonen, en druk alleen een vaste tekst af voor gelukt of mislukt. Gebruik geen
interactieve evaluator die objecten, fouten of inhoud terugtoont. Dit controleert alleen het lezen en
vervangt de SHA-256-vergelijking en `checkSnapshot` niet.

## Aparte goedkeuring van Brent

Elk van deze stappen vraagt vooraf apart akkoord van Brent: deployment, het kopiëren van de opgeslagen
staat, het overzetten van bestanden van de server, het vastleggen van een ronde, de echte test, en een
replay met echte koersdata (ook het ophalen of kopiëren van die koersdata). Brent beslist over de merge.
