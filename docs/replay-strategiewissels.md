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

**Over alles**: het oordeel kijkt naar het R-verschil per week, met elke wissel in de week van zijn
wisseldatum (maandag 00:00 UTC) en lege weken daartussen als nul. Minder dan 30 vergelijkbare
wissels of 26 weken geeft `insufficient` met elke tekortkoming; anders `shadow_better` bij
t ≥ 2,06, `current_better` bij t ≤ −2,06, en anders `no_difference`.

## De getallen van het protocol (versie 1)

| Getal | Waarde | Waarom |
|---|---|---|
| Venster | 28 dagen | Bij ongeveer twaalf trades per maand (`docs/holdout-voorstel.md`) zo'n elf trades per strategie. |
| Schaduwtrades | 5 | De proeftelling van de bot (na vijf live trades wordt niet meer gewisseld). |
| Uiterste beslissing | 14 dagen | Houdt de schaduwperiode binnen het venster. |
| Trades per variant | 5 | Ondergrens aan bewijs per variant in één wissel. |
| Wissels / weken | 30 / 26 | Globale ondergrenzen voor een oordeel. |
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
- Weektoewijzing per wisseldatum; vaste kritieke waarde 2,06.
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

**Uitvoermap.** Geef een map die nog niet bestaat (ook tussenliggende mappen worden gemaakt) of een
echte, lege map, zonder verborgen bestanden. Een bestand, een link of een map met iets erin geeft
meteen exitcode 1, nog vóór de koersen gelezen worden. Bestaande bestanden worden nooit overschreven of
verwijderd. Een nieuwe map wordt pas gemaakt als de replay en het rapport klaar zijn. Daarna komt eerst
`result.json` (alle gegevens, wissels en trades) en als laatste `report.md` (Engels rapport); pas dan is
de run klaar. Mislukt het schrijven, dan noemt de melding het ontbrekende bestand en de systeemcode
(bijvoorbeeld `ENOSPC`); een al geschreven `result.json` blijft staan. Kies voor een nieuwe poging een
nieuwe of lege map.
