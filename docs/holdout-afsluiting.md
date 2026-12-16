# Holdout-afsluiting van de labdata (R-12C, variant A)

Dit document beschrijft hoe de bot de ontwikkeldata van het lab op het moment T vastlegt en het lab
daarop houdt tot S. Alles gebeurt in PAPER/DEMO: de bot plaatst geen echte orders en dit onderdeel
verandert niets aan handel, signalen, score, risico, broker, opgeslagen staat of deployment.

Code: `src/core/labCutoff.ts` (zuiver, zonder I/O of klok), `bot/labFreeze.ts` (coördinator en
bestand) en een kleine aansluiting in `bot/main.ts`. Tests: `tests/labCutoff.test.ts` en
`tests/labFreeze.test.ts`, met verzonnen koersen.

## T, S en de laatste bar

| Moment | New York | UTC | Nederland |
| --- | --- | --- | --- |
| T (afsluiting) | vrijdag 15 januari 2027 17:00 | 22:00 | 23:00 |
| laatste bar (start) | vrijdag 16:00 | 21:00 | 22:00 |
| laatste bar (einde) | vrijdag 17:00 | 22:00 | 23:00 |
| S (hervatting) | zondag 31 januari 2027 17:00 | 22:00 | 23:00 |

De laatste bar is de laatste H1-bar binnen markturen die vóór T gesloten is:
`finalBarStart(T)` neemt het uur vóór T en gaat terug zolang de markt dicht is. Dat is dezelfde
regel als `finalBarAt` van het holdoutprotocol; de tests controleren dit voor alle vrijdagen van
2027, ook direct na beide zomertijdwisselingen, en voor T−1 ms, T+1 ms en T+59 minuten.

De gewone labdata laat altijd de nieuwste bar vallen (die kan nog vormen). Voor de export gebeurt
dat niet: op zaterdag blijft de bar van vrijdag 16:00 New York erin. Bars na de laatste bar (zoals de
vormende bar van zondag 17:00 New York en alles daarna) worden weggeknipt. Een export bevat dus nooit
een bar uit het testvenster.

## Herkomst van de koersgeschiedenis

De bot noteert per cTrader-marktobject vlak vóór elke `loadResearch` de tijd en het label. Alleen een
lading die bars oplevert en bij afloop nog hetzelfde label heeft, telt; een lading met een gewijzigd
label wist de vorige notitie. Een mislukte, lege of nog lopende lading laat de vorige notitie staan.
Een export wordt alleen gemaakt van een lading die begon op of na T en vóór S, onder het label dat nu
geïnstalleerd is. Een lading die vóór T begon, telt nooit, ook niet als ze pas na T klaar is: de
vrijdagbar kon toen nog vormen.

Kansen op zo'n lading: de dagelijkse herlaadbeurt (24 uur na de vorige geslaagde lading, bijvoorbeeld
zaterdag 06:00 UTC), een herstart, en de herhaalpogingen na een fout: verbonden na 15 minuten, daarna
steeds dubbel zo lang tot hoogstens vier uur; zonder verbinding elke 15 minuten. Na een lading zonder
bars wacht de bot een dag. De gewone verversing elke 30 minuten blijft bestaan; er is geen extra
planning voor T. De garantie van T geldt dus voor de data, niet voor het tijdstip: tussen T en de
eerste vastlegging kan het lab nog even op gewone data zoeken. Die zoekresultaten tellen niet voor
de export; de holdout gebruikt alleen wat op de vastgelegde data is gescoord.

## Zes toestanden

Per verversing beslist de bot, met een verse klokwaarde, in deze volgorde:

1. **wacht**: vóór T. Het lab werkt op zijn gewone data.
2. **voorbij**: op of na S. Het lab werkt weer op zijn gewone data.
3. **uit**: geen cTrader geïnstalleerd, of het tijdvak is niet H1. Gewone data.
4. **ongeldig**: er ging iets mis met een bestaande export, het bestand of de map (zie onder). Gewone
   data tot een herstart. De reden staat in de status; in het log komt één `err`-regel.
5. **vast**: een geverifieerde export voor dit label. Het lab krijgt de vastgelegde paren met bron
   `history H1 · <label>`, soort `real`, niet voorlopig, en weergave
   `koersgeschiedenis H1 tot de afsluiting`.
6. **zoekt**: anders. Gewone data; de bot probeert het bij de volgende verversing opnieuw.

Alleen **vast** verandert wat het lab krijgt. In alle andere toestanden is de keuze precies die van
`chooseLabData`. De autopilot volgt het lab zoals altijd: wat hij ontplooit, wisselt, degradeert of
als les beslist, blijft gelden, ook na S. Dat is een aanvaard blijvend effect.

Op de vastgelegde data loopt de nieuwste bar niet meer mee. De gezondheidscontrole waarschuwt daarom
na ongeveer vijf dagen dat de labdata oud is; dat is verwacht tot S. Wie het lab liever stilzet, kan
het lab uitzetten (`NEONFX_LAB=off`); de afsluiting zelf loopt dan gewoon door: de verversingen, het
maken en controleren van de export en de toestanden blijven werken. Wel stoppen dan het zoeken en de
wachtende hertests. Wachtende hertests worden alleen afgewerkt terwijl het lab draait; zolang
`lab.retest` boven 0 staat of de scores voorlopig zijn, levert de opgeslagen staat geen bruikbaar bord
op voor een kopie. Een herstart van de bot verifieert de export op schijf opnieuw van begin af aan.

Om precies S draait één timer (één keer geregistreerd, vóór de eerste verversing; lange wachttijden
worden in stukken van hoogstens 2^31−1 ms gedeeld). Stond het lab op **vast**, dan krijgt het meteen
zijn gewone data. In elke andere toestand meldt de bot alleen **voorbij** en stuurt hij het lab niets.

## Het bestand

Pad: `<data>/holdout/lab-afsluiting-2027-01-15.json`. De map `holdout` wordt alleen gemaakt (0700)
nadat een volledige kandidaat klaarligt; het bestand met `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`
en 0600. Vlak vóór het maken van de map en apart vlak vóór het openen vraagt de bot of hij de datamap
nu bezit en niet in de wacht staat, en leest daarna de klok: op of na S begint hij niet meer.
Tijdens het schrijven vraagt hij het opnieuw vóór elke schrijfactie en elke fsync. Daarna synchroniseert
hij het bestand, de holdoutmap en de datamap, in die volgorde, en leest hij het bestand terug via de
normale controle. Het bestand wordt nooit overschreven, ingekort, hernoemd of verwijderd; na een fout
blijft het staan zoals het is en wordt de toestand **ongeldig**.

Inhoud: precies `JSON.stringify({source, datasets})`, zonder witruimte en zonder BOM, met per paar
`symbol, pip, spreadPips, conv, candles` en per bar `t, o, h, l, c, v`, getallen zonder afronding.
De bron is `history H1 · ` plus het label van de broker; dat label kan een accountnummer bevatten. De
velden onder `lab.cutoff` en de logregels van de afsluiting (ook de onderzoeksregel bij de verversing
om S, die vaste woorden gebruikt) tonen die bron daarom nooit: alleen de bestandsnaam, de SHA-256 van
de bytes, het aantal paren en het totaal aantal bars. Bestaande velden en regels buiten de afsluiting
blijven zoals ze waren en kunnen het account wel bevatten: `lab.dataId` en het label van de labdata in
de status, de brokervelden, en de onderzoeksregel van een gewone verversing.
Pip, spread en omrekening volgen uit de instrumenten en de laatste slotkoersen in de export zelf,
nooit uit live prijzen.

Bij elke lezing (bestaand bestand, `EEXIST`, terugleesactie): `lstat` eerst, alleen een gewoon
bestand, openen met `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, `fstat` op type, eigenaar, rechten (geen
groep of anderen) en grootte (hoogstens 268.435.456 bytes), precies die grootte lezen en dan alles
controleren: geldige UTF-8, de juiste paren in de juiste volgorde, de bron, minstens 3000 bars per
paar, de laatste bar exact, geldige H1-reeksen, en byte voor byte dezelfde tekst als de bot zelf zou
maken. Een bestand van een andere bron geeft **ongeldig** met reden `export hoort bij een andere bron`.

Na verificatie pint de bot de selectie in het geheugen, met de SHA-256 en `dev`, `ino`, `size`,
`mtimeMs`, eigenaar en rechten. Bij elke volgende verversing controleert hij map en bestand opnieuw
met `lstat` (type, eigenaar, rechten, dezelfde dev/ino/grootte/mtime) en het label; de inhoud leest
hij niet opnieuw. Verdwijnt of verandert het bestand of de map, dan wordt het **ongeldig** en maakt
deze bot het niet opnieuw. Bekende beperking: wie op dezelfde inode een bestand van dezelfde grootte
herschrijft en de mtime terugzet, valt niet op; het lab houdt dan de eerder geverifieerde selectie.
De datamap en de holdoutmap worden daarom als vertrouwd beschouwd; wie zekerheid wil, vergelijkt de
SHA-256 van het bestand extern met de waarde uit `/status`.

Back-ups: `deploy/neonfx-backup` neemt de export mee, omdat alleen `data/history` is uitgesloten.
Een controle van de vertrouwelijkheid van de back-ups op de host, of een aparte uitsluiting, hoort bij
een apart goedgekeurde deployment.

## Handmatige, private kopie

Er is geen CLI en geen automatische kopie. Werkwijze, telkens alleen na akkoord van Brent:

1. Lees `/status` en noteer `time`, en controleer `lab.cutoff.state = vast`, `lab.provisional = false`,
   `lab.retest = 0` en `lab.cutoff.export.sha256`.
2. Wacht op een volgende geslaagde opslag. Kopieer dan de opgeslagen staat (alleen met akkoord).
   Controleer dat `savedAt` later is dan de genoteerde `time`: `savedAt` is een getal in
   milliseconden sinds 1970 (UTC), `time` een ISO-tijd; zet `time` om met `Date.parse(time)` en
   vergelijk de twee getallen. Let op: `savedAt` is `Math.max(klok, vorige savedAt + 1)`, dus bij een
   onbetrouwbare klok kan hij voorlopen en bewijst hij niets. Herhaal dan de kopie na een volgende
   opslag en vergelijk het laatste `[run, saves]`-item van `line` in beide kopieën. `run` is een
   willekeurige naam per start van de bot en heeft geen volgorde: de tweede kopie is alleen nieuwer
   als `run` gelijk is en `saves` strikt groter. Is `run` anders, dan is de bot tussendoor herstart;
   begin dan opnieuw bij stap 1 (status aflezen) en maak daarna twee kopieën binnen dezelfde run.
3. Kopieer de export (alleen met akkoord) en vergelijk de SHA-256 van de originele bytes met de
   genoteerde waarde.
4. Controleer privé, zonder de inhoud te tonen: eerst alleen de parsers, daarna de gecombineerde
   controle `parseSnapshot`, `parseDevData` en `checkSnapshot` bij T, met de standaardcommissie 3,5.
   Alleen die gecombineerde controle bewijst dat het bord op deze data is gemaakt.
5. Mislukt iets, dan kan de kopie later opnieuw. Voor een opneembare ronde blijven ook nodig: 150
   geteste regels, acht kiesbare regels uit minstens drie families, geslaagde controles en
   financiering, en het vastleggen van de ronde vóór S.

T met hele weken verschuiven, met een nieuwe deployment, is alleen bedoeld voor het geval dat vóór S
geen opneembare ronde lukt.

## Aparte goedkeuring van Brent

Elk van deze stappen vraagt vooraf apart akkoord van Brent: deployment, het kopiëren van de opgeslagen
staat, het overzetten van bestanden van de server, het vastleggen van een ronde, de echte test, en een
replay met echte koersdata (ook het ophalen of kopiëren van die koersdata). Brent beslist over de merge.
