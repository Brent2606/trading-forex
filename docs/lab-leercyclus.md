# Lab: de leercyclus oefenen op verzonnen koersen

Deze handleiding beschrijft hoe je de leercyclus van begin tot eind doorloopt met de commando's zelf: van een
mislukte test op verzonnen koersen naar het volgende plan. Alles is PAPER: er zijn geen orders, geen broker, geen
netwerk en geen echte koersen. De oefening zegt niets over een echte markt; ze laat alleen zien dat de regels van de
cyclus werken.

## Wat je nodig hebt

- Node 22.
- Een eigen geheugenbestand alleen voor de oefening (zie "Waarom een eigen geheugenbestand").
- Een prijsbestand met verzonnen koersen (`"invented": true`) per test. Echte koersen zijn op slot: `preview`, `show`
  en `record` weigeren een test waarvan de data niet `synthetic` is, nog voordat het prijsbestand wordt geopend.

## De drie commando's bouwen

Bouw elk commando in een eigen map buiten de checkout; alle drie heten ze `cli.js`, dus gebruik drie mappen:

```sh
npx vite build --ssr src/memory/cli.ts --outDir <map buiten de checkout>/memory
npx vite build --ssr src/generate/cli.ts --outDir <map buiten de checkout>/generate
npx vite build --ssr scripts/cycle/cli.ts --outDir <map buiten de checkout>/cycle
```

Daarna: `node <map>/memory/cli.js add ...`, `node <map>/generate/cli.js practice ...` en
`node <map>/cycle/cli.js preview ...`.

## De eerste strategie en test

Schrijf de eerste records met `add` van het geheugencommando, elk record als één JSON-object in een eigen bestand:

```sh
node <map>/memory/cli.js add oefen.jsonl strategie.json
node <map>/memory/cli.js add oefen.jsonl test.json
```

- Het strategierecord bevat de genoom van de regel; zijn ID is de vingerafdruk daarvan
  (`node <map>/memory/cli.js fingerprint ...`).
- Het testrecord heeft `"synthetic": true` en `"unseen": false`, tijdschaal `hour`, een periode die uiterlijk op
  2018-12-31 eindigt, en een `judge` met `targetMilliR` (50 tot en met 500), `testFrom` (de eerste dag van het
  testdeel) en `inputSha256`: de SHA-256 van de bytes van het prijsbestand. Het selectiedeel en het testdeel zijn elk
  minstens 365 dagen.
- Een prijsbestand met een andere hash wordt geweigerd (`refused: input-hash`); verander dus niets meer aan het
  prijsbestand nadat de test is vastgelegd.

## De stappen van één ronde

1. `node <map>/cycle/cli.js preview oefen.jsonl TEST_ID prijzen.json`
   zegt of het testdeel lang genoeg is voor het doel (zie "De voorspelling"). Het kiest dezelfde variant als `show`
   en laat geen enkele variant op een bar van het testdeel lopen.
2. `node <map>/cycle/cli.js show oefen.jsonl TEST_ID prijzen.json`
   draait de ronde en drukt het rapport af.
3. `node <map>/cycle/cli.js record oefen.jsonl TEST_ID prijzen.json RESULT_ID DATUM`
   drukt het resultaatrecord af als één JSON-regel. Er wordt niets geschreven.
4. Zet die regel in een bestand en voeg hem toe: `node <map>/memory/cli.js add oefen.jsonl resultaat.json`.
   Het geheugen bevat dan de reden waarom de test mislukte.
5. `node <map>/generate/cli.js practice oefen.jsonl`
   drukt de gerangschikte volgende oefenplannen af. Het volgende plan noemt de mislukte test als bron.
6. `node <map>/generate/cli.js practice-write oefen.jsonl PLAN_ID data.json DATUM`
   schrijft het gekozen plan vast: eerst de nieuwe strategieën, dan de test met `"synthetic": true` en
   `"unseen": false`. `data.json` bevat één object `{"source", "from", "to", "judge"}`.

Daarna begint de volgende ronde met stap 1, met het plan-ID als `TEST_ID` en een nieuw prijsbestand voor de periode
uit `data.json`.

## Eerst proberen in een kopie

Het vastleggen van een plan telt zijn pogingen meteen, ook als de test nooit draait, en een geschreven plan-ID wordt
niet opnieuw aangeboden. Probeer daarom eerst in een verse kopie van het geheugen:

```sh
cp oefen.jsonl proef.jsonl
node <map>/generate/cli.js practice-write proef.jsonl PLAN_ID data.json DATUM
node <map>/cycle/cli.js preview proef.jsonl PLAN_ID prijzen.json
```

Is het antwoord `No` of `Unknown`, gooi de kopie weg en probeer een andere periode in een nieuwe kopie. Pas als het
plan je bevalt, schrijf je het met `practice-write` in het echte oefengeheugen. Neem voor elke proef een nieuwe kopie:
een kopie waarin al een proef staat, telt die pogingen en die periode mee.

## De voorspelling (`preview`)

`preview` kijkt alleen naar de selectietrades van de variant die `show` zou kiezen (gekozen op de bars vóór de
splitsing) en rekent door alsof het testdeel in hetzelfde tempo handelt en dezelfde wekelijkse spreiding van
resultaten na kosten heeft. Het testdeel is lang genoeg als het aan beide grenzen voldoet:

- minstens 30 verwachte trades (naar beneden afgerond);
- 2,8 verwachte standaardfouten van het gemiddelde na kosten zijn ten hoogste het doel.

Resultaten en doel worden eerst op hele micro-R afgerond, net als in de diagnose; de beslissing valt op hele getallen,
zonder drijvende komma. Het rapport geeft de verwachte trades en de benodigde lengte in hele dagen: met zoveel dagen is
het antwoord `Yes`, met een dag minder `No`. Die lengte staat naast de lengte die het testdeel nu heeft, bij `Yes` en
bij `No`, en hangt niet af van die huidige lengte. Los daarvan eist het geheugen voor elk deel minstens 365 dagen; dat
is geen ondergrens van de berekende lengte.

- Met minder dan 30 selectietrades, of zonder berekenbare wekelijkse spreiding, is het antwoord `Unknown`. Het rapport
  noemt welke van de twee het is en geeft dan geen verwachte trades en geen benodigde lengte (`–`). Het advies is een
  langer selectiedeel.
- Had geen variant 30 selectietrades met een berekenbare wekelijkse t, dan kiest de cyclus de variant met het kleinste
  ID als terugval; het rapport meldt dat.
- Het antwoord is een advies. Het voorspelt geen oordeel: een te kort testdeel kan toch slagen en een lang genoeg
  testdeel kan toch mislukken. `Yes` betekent niet dat de regel een voordeel heeft.
- Het antwoord is hetzelfde, hoe de koersen van het testdeel ook zijn, zolang het prijsbestand als geheel wordt
  geaccepteerd.
- Een handgeschreven regel die de cyclus niet kan draaien (geen genoom, of een genoom dat niet in genormaliseerde vorm
  is geschreven) wordt al bij `preview` geweigerd met `refused: strategies`.

## Welke reden tot welk volgend plan leidt

| Reden van de mislukte test | Wat `practice` doet |
| --- | --- |
| Meetfout (measurement-error) | geen plan: eerst de meting herstellen |
| Gekozen door geluk (selection-luck) | geen plan: de richting sluit, of wordt geparkeerd (zie hieronder) |
| Te weinig bewijs (too-little-evidence) | `more-data`: dezelfde varianten over een strikt langere periode |
| Geen signaal vóór kosten (no-signal-before-costs) | geen plan: de richting sluit, of wordt geparkeerd (zie hieronder) |
| Signaal kleiner dan de kosten (signal-below-costs) | `wider` (stop en doel 1,5 keer zo wijd) en `longer` (de volgende langere tijdschaal) |
| Niet blijvend (not-persistent) | `other-period`: dezelfde varianten in een andere periode |
| Echt, maar te dun (real-but-thin) | `wider` |

- De les komt uit het laatste resultaat van de richting dat niet is afgebroken. Een meetfout gaat altijd voor, ook als
  er meer redenen zijn. Verder telt de eerste reden, en bij een grensgeval de laatste reden.
- Een richting sluit zodra een geplande test (niet retrospectief) zonder grensgeval geen signaal vóór kosten vindt of
  geluk als keuze aanwijst, ook als er later nog resultaten komen. Komt dezelfde les uit een grensgeval of een
  retrospectieve test, dan wordt de richting alleen geparkeerd: ook dan geen plan. Andere lessen uit een grensgeval
  of een retrospectieve test werken gewoon zoals in de tabel.
- Een richting sluit ook als ze 90 of meer pogingen heeft.
- Een geslaagde test geeft geen plan: op verzonnen koersen zegt dat niets over een echte markt.
- Een afgebroken test leert niets; een test zonder resultaat laat de richting wachten.

## De regels voor plannen

- Een plan heeft ten hoogste 8 varianten, vastgelegd vóór de run. Uit de bron tellen de eerste 8 bruikbare
  strategieën in de volgorde van de brontest: bekend, niet ingetrokken, met een genoom en van dezelfde soort regel als
  de richting. Pas daarna wordt verwijd. Verwijden maakt stop en doel 1,5 keer zo wijd en normaliseert dan: afgerond op stappen van
  0,1, met de stop hoogstens 4 en het doel hoogstens 8 ATR. Een variant die daardoor niet verandert, valt weg; zonder
  varianten geen plan.
- Een richting heeft ten hoogste 90 pogingen. Elke test telt zijn pogingen mee, ook een ingetrokken test, en een plan
  telt zijn pogingen vanaf het moment dat `practice-write` het schrijft, ook als het nooit draait.
- Alleen een plan op de tijdschaal `hour` waarvan de data uiterlijk op 2018-12-31 eindigt, kan worden geschreven. Een
  `longer`-plan uit een test op `hour`, zoals in deze rondgang, gaat naar `4-hour`: het wordt wel getoond, maar niet
  geschreven. Alleen een `longer`-plan uit een test op `minute` komt op `hour` uit en kan worden geschreven.
- De periode mag niet overlappen met die van een eerdere test op verzonnen koersen van dezelfde strategie en markt,
  welke tijdschaal ook en ingetrokken of niet; begin- en einddag tellen mee.
- Voor `more-data` moet de nieuwe periode strikt langer zijn dan die van de bron: een even lange periode wordt geweigerd.
- Een geschreven plan-ID wordt niet opnieuw aangeboden, ook niet na intrekking of een afgebroken run.

## Waarom een eigen geheugenbestand

`practice` en `practice-write` leren alleen van tests op verzonnen koersen, met precies dezelfde lesregels, rangorde,
pogingenbudget en perioderegels als `show` en `write`. Ze weigeren daarom met code 1 een geheugen dat een test op echte
koersen of op ongeziene data bevat, ook een ingetrokken test:

```text
practice needs a memory file with tests on invented prices only, and none on unseen data
```

Ze weigeren ook een geheugen dat niet precies zo gespeld is als `add` het schrijft, omdat het cyclus-commando zo'n
bestand niet accepteert en een plan eruit dus nooit zou kunnen draaien:

```text
practice needs a memory file as the add command writes it
```

De volgorde ligt vast: eerst de regelfouten van een bestand dat geen geldig geheugen is, dan de spelling, dan de soort
tests. Bij een weigering blijft het bestand zoals het was. Houd het oefengeheugen dus apart van het
onderzoeksgeheugen en schrijf het alleen met `add` en `practice-write`.

Omgekeerd leren `show` en `write` niets van tests op verzonnen koersen, en `write` schrijft nooit een oefenplan.
