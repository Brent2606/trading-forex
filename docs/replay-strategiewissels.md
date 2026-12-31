# Replay van strategiewissels (PAPER-onderzoek)

Speelt de autopilot en het lab van de bot opnieuw af op historische uurkoersen uit lokale
CSV-bestanden en vergelijkt bij elke strategiewissel twee regels. Alles op papier: geen broker,
order, live-account of netwerk. Brent beslist later en apart of de regel van de bot verandert.

## De twee varianten

Bij een wissel vervangt de bot een strategie op proef meteen door een kandidaat die beter scoort.
De replay start dan twee lege paper-accounts, één per strategie, die elk 28 dagen lopen.

- **Huidig** (de regel van nu): de kandidaat neemt het meteen over; alle trades van zijn account tellen.
- **Schaduw eerst**: de zittende strategie blijft handelen; de kandidaat handelt in de schaduw mee
  en neemt het pas over als hij zich bewezen heeft:

1. Neem de trades van de kandidaat zonder de trades die aan het einde van het venster gedwongen
   gesloten zijn, op volgorde van sluittijd, openingstijd, positienummer.
2. Het beslismoment is de sluittijd van de **vijfde** trade als die uiterlijk **14 dagen** na de
   wissel valt, anders precies 14 dagen na de wissel.
3. Tel de trades van de kandidaat die tot en met dat moment sloten (ook gelijktijdige) en hun R, en
   de R van de zittende strategie tot en met dat moment (ook zonder eindtrades).
4. Promotie alleen als, in deze volgorde: er minstens vijf zijn ("too few shadow trades"), de som R
   van de kandidaat boven nul ligt ("shadow result not above zero") en hoger is dan die van de
   zittende strategie ("not better than the strategy in place").
5. Bij afwijzing telt de schaduwvariant alle trades van de zittende strategie; bij promotie die van
   de zittende strategie die vóór het beslismoment openden (ook als ze later sluiten) plus die van
   de kandidaat die op of na het beslismoment openden. Eerdere trades van de kandidaat waren schaduw.
6. Houden de koersen op vóór het beslismoment, dan is er geen beslissing ("none") en telt de
   schaduwvariant alle trades van de zittende strategie.

Verschillen zijn schaduw min huidig, exact berekend; alleen het rapport rondt af.

## Te weinig bewijs

**Per wissel** (`too little evidence` met de reden): *incomplete* als de koersen ophouden vóór het
einde van het venster (er worden geen trades verzonnen), *thin* als een variant minder dan vijf
trades heeft. Alleen *ok* telt voor het oordeel; ok en thin samen staan er ter informatie bij.

**Uitvalredenen.** Het rapport telt elke afgevallen wissel onder precies één oorzaak:

1. de huidige variant heeft minder dan vijf trades (`the current variant has fewer than 5 trades`);
2. de schaduwvariant heeft minder dan vijf trades (`the shadow variant has fewer than 5 trades`);
3. beide varianten hebben minder dan vijf trades (`both variants have fewer than 5 trades`);
4. de koersen houden op vóór het einde van het venster (`the prices end before the window does`);
   zo'n wissel telt alleen hier, hoeveel trades hij ook heeft.

De eerste drie samen zijn de *thin* wissels. Dunne wissels weglaten is niet vanzelf neutraal: valt
de ene variant veel vaker af dan de andere (bijvoorbeeld de huidige omdat een nieuwe kandidaat
weinig handelt), dan bestaat de vergelijking alleen nog uit wissels waarin die variant wel genoeg
handelde, en dat kan een variant bevoordelen. Door de aantallen per oorzaak te tonen, ook als ze
nul zijn, zie je of dat speelt. Daarna volgt `comparable: N of M swap moments`.

**Over alles**: het oordeel kijkt naar het R-verschil per actieve week (zie hieronder): elke trade
telt in de week waarin hij sloot (maandag 00:00 UTC), schaduw positief en huidig negatief. Minder
dan 30 vergelijkbare wissels of 26 actieve weken geeft `insufficient` met elke tekortkoming; anders
`shadow_better` bij t ≥ 2,06, `current_better` bij t ≤ −2,06, en anders `no_difference`. De
oordeelregel noemt ook het aantal weken in de reeks.

## Overlap tussen de volgperiodes

Elke wissel wordt 28 dagen gevolgd. Liggen twee wissels minder dan 28 dagen uit elkaar, dan
overlappen hun volgperiodes: ze handelen op dezelfde koersdagen, dus hun uitkomsten zijn niet
onafhankelijk. Versie 1 boekte de hele uitkomst van een wissel in de week van de wisseldatum; zo
kwamen resultaten van dezelfde koersdagen in verschillende waarnemingen terecht, en telden weken
zonder actief venster mee voor het minimum. Versie 2 doet het zo:

- Elke getelde trade wordt geboekt in de kalenderweek (vanaf maandag 00:00 UTC) waarin hij
  sloot: de schaduwvariant positief, de huidige negatief. Een trade die na promotie in beide
  varianten telt, valt in zijn sluitweek tegen zichzelf weg.
- Een wissel is actief van de week van de wissel tot en met de week van het einde van zijn venster;
  sluit een getelde trade later (bijvoorbeeld op de eindtijd van het venster), dan loopt het venster
  door tot en met die sluitweek.
- Per actieve week is er één waarneming, hoeveel wissels er ook tegelijk actief zijn. Een actieve
  week zonder gesloten trade telt als nul. Weken zonder actief venster worden weggelaten, ook
  gaten tussen twee periodes; de weken aan weerszijden van een gat zijn dan opeenvolgende
  waarnemingen.
- Het minimum van 26 weken geldt voor deze reeks actieve weken; dertig wissels in dezelfde vijf
  weken geven vijf waarnemingen en dus `insufficient`.
- De Newey-West-correctie met lag 4 weken blijft: een venster loopt over vier tot vijf weken, dus
  opeenvolgende weken hangen nog steeds samen, en die afhankelijkheid zit in de standaardfout.

Alleen *ok*-wissels tellen mee; dunne en onvolledige wissels zitten niet in de weken. Het rapport
toont ook hoeveel vergelijkbare wissels een andere overlappen (vensters die alleen precies op
elkaar aansluiten tellen niet) en hoeveel er hoogstens in één week actief zijn; `result.json`
bevat de weekrijen (`weeks`: week, maandag in UTC-milliseconden, aantal actieve wissels, som R) en
de overlap (`overlap`).

## De getallen van het protocol (versie 2)

Het protocol is versie 2 (`PROTOCOL.version`, met `evidenceWeek: 'trade close'`). Met versie 1 is
nooit een replay gedraaid; de getallen hieronder zijn ongewijzigd, alleen de weektoewijzing is
nieuw.

| Getal | Waarde | Waarom |
|---|---|---|
| Venster | 28 dagen | Bij ongeveer twaalf trades per maand (`docs/holdout-voorstel.md`) zo'n elf trades per strategie. |
| Schaduwtrades | 5 | De proeftelling van de bot (na vijf live trades wordt niet meer gewisseld). |
| Uiterste beslissing | 14 dagen | Houdt de schaduwperiode binnen het venster. |
| Trades per variant | 5 | Ondergrens aan bewijs per variant in één wissel. |
| Wissels / weken | 30 / 26 | Globale ondergrenzen voor een oordeel: 30 vergelijkbare wissels en 26 actieve weken. |
| Week van een resultaat | sluitweek | Elke trade telt in de kalenderweek (maandag 00:00 UTC) waarin hij sloot; alleen actieve weken. |
| Kritieke t | 2,06 | Tweezijdige 5%-grens van Student t bij 25 vrijheidsgraden; vast, ook bij meer weken. |
| Newey-West lag | 4 weken | De vensters van vier weken overlappen, dus opeenvolgende weken hangen samen. |
| Power z | 0,84 | 80% onderscheidend vermogen: kleinste aantoonbare verschil = (2,06 + 0,84) × standaardfout. |

**Versieregel:** wie een getal of de schaduwregel verandert, verhoogt `PROTOCOL.version` in
`src/replay/protocol.ts`. Uitkomsten van verschillende versies vergelijk je niet.

## Beperkingen van het model

- Kleiner lab: minder zoekbudget dan de bot, dus andere kandidaten en wissels.
- Uurkaarsen en vaste spread: geen bredere spread, geen financieringskosten.
- Vullingen: openingen en gaten door een stop op de opening; binnen het uur eerst een geraakte stop
  (met ATR-slip), dan een geraakt doel (op het doel).
- Onafhankelijke vensters: een venster verandert niets aan latere wissels.
- Losse accounts met één strategie: geen gedeelde portefeuille-effecten.
- Na promotie komen de trades van de kandidaat uit zijn eigen schaduwaccount.
- Weektoewijzing per sluitdatum van elke trade (maandag 00:00 UTC), alleen actieve weken; vaste
  kritieke waarde 2,06.
- Lessen worden meteen tegen de historie gecontroleerd; de bot wacht op zijn lab.
- Einde venster: het eerste klokuur op of na 28 dagen; een paar zonder bar sluit op zijn laatst
  gepubliceerde koers.

## Gebruik

Zet per paar één CSV-bestand met uurbars in een map, met de paarnaam in de bestandsnaam. Andere
bestanden worden met de reden overgeslagen; twee bruikbare bestanden voor één paar of geen enkel
geven exitcode 1. Bars vóór 1970-01-01 UTC worden geweigerd (de timers van de autopilot beginnen bij
tijd nul), net als koersen die niet op het pipette-raster passen. `--from` en `--to` zijn inclusieve
UTC-grenzen voor het begin van een klokuur, op middernacht: `--to 2025-03-31` neemt 2025-03-31
00:00 nog mee en niets daarna.

```
npx vite build --ssr src/replay/cli.ts --outDir /tmp/swap-replay-build
node /tmp/swap-replay-build/cli.js <koersen> <uitvoermap> [--settings instellingen.json] [--seed 1] \
  [--lab-bars 6000] [--refresh-bars 24] [--steps-per-bar 20] [--warmup-steps 3000] [--from 2024-01-01] [--to 2024-12-31]
```

De build maakt `cli.js` in de opgegeven map; bouw buiten de checkout. Het instellingenbestand bevat
alleen `account`, `guard` en `autopilot`.

**Bestanden terugvinden.** Meldingen, `result.json` en `report.md` noemen nooit een bestandsnaam of
pad. Elk item in de koersmap, ook een verborgen, krijgt een nummer vanaf 1 in gesorteerde
naamvolgorde (per teken, hoofdletters vóór kleine letters; voor gewone namen gelijk aan
`LC_ALL=C ls -A`), met het paar alleen bij een `.csv`-bestand waarvan de naam een bekend paar
bevat, en de eerste 12 tekens van de SHA-256 van de inhoud, bijvoorbeeld
`file 3 (EURUSD, sha256 0123456789ab)`. Zoek het bestand met
`find -L <map> -maxdepth 1 -type f -exec shasum -a 256 {} +` (dat neemt ook verborgen bestanden en
links naar een bestand mee; `<map>/*` slaat verborgen bestanden over) en vergelijk het begin van de
hash. Eén bestand controleer je met de naam tussen enkele aanhalingstekens, ook een verborgen:
`shasum -a 256 '<map>/.EURUSD oud.csv'`. `result.json` bewaart voor gebruikte bestanden ook de
volledige hash, het aantal bars en de eerste en laatste tijd. Staat er `hash unavailable`, dan waren er geen bytes te lezen: een
map, een link zonder doel of een onleesbaar bestand. Dan helpen alleen het nummer en eventueel het paar.

**Kruisparen tegen de dollarparen.** Vóór de replay vergelijkt het commando elk paar zonder dollar
met zijn twee dollarparen, bijvoorbeeld CADJPY met USDCAD en USDJPY (CADJPY = USDJPY / USDCAD). Een
uur wijkt af als de high van het kruispaar méér dan 0,5% boven, of de low méér dan 0,5% onder, wat de
highs en lows van de twee dollarparen toelaten; precies 0,5% mag. Heeft één UTC-kalendermaand 24 of
meer afwijkende uren, dan wordt niets gedraaid en eindigt het commando met exitcode 1 en één melding
met het paar, zijn twee dollarparen, het aantal maanden en de slechtste maand met haar uren. De check
kan niet zeggen welk bestand fout is. Koersen worden exact vergeleken zoals ze in het bestand staan,
ook met meer cijfers dan een getal kan bevatten. Elk uur dat alle drie bestanden hebben telt mee, ook
buiten `--from` en `--to`. Ontbreekt een dollarbestand of hebben de drie bestanden geen enkel uur
gemeen, dan meldt stderr dat het paar niet vergeleken is en draait de replay gewoon; de bestaande eis
dat de replay elk resultaat naar USD kan omrekenen blijft gelden. Wie `runReplay` vanuit code aanroept,
moet de check zelf doen, met beide delen van `readPrices`: `const { series, written } = readPrices(map)`
en daarna `checkCrossRates(series, written)` uit `src/replay/crossRates.ts`. De getallen in de candles
alleen zijn niet genoeg, want daarin zijn de cijfers voorbij de precisie van een getal al verloren.

**Uitvoermap.** Geef een map die nog niet bestaat (ook tussenliggende mappen worden gemaakt) of een
echte, lege map, zonder verborgen bestanden. Een bestand, een link of een map met iets erin geeft
meteen exitcode 1, nog vóór de koersen gelezen worden. Bestaande bestanden worden nooit overschreven of
verwijderd. Een nieuwe map wordt pas gemaakt als de replay en het rapport klaar zijn. Daarna komt eerst
`result.json` (alle gegevens, wissels en trades) en als laatste `report.md` (Engels rapport); pas dan is
de run klaar. Mislukt het schrijven, dan noemt de melding het ontbrekende bestand en de systeemcode
(bijvoorbeeld `ENOSPC`); een al geschreven `result.json` blijft staan. Kies voor een nieuwe poging een
nieuwe of lege map.
