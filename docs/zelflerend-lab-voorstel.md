# Voorstel: een lab dat leert van mislukkingen

**Status:** voorstel van 13 december 2026. **Er is niets van gebouwd.** Dit document verandert de bot, het
lab in de bot en de autopilot niet. Met het samenvoegen van dit document stemt de eigenaar alleen in met
de richting: mislukkingen sturen de volgende onderzoeksvraag, niet de trades. Elke volgende stap, ook een
latere onderzoeksvraag en elke wijziging aan de bot, krijgt een eigen PR, een onafhankelijke Codex-review
en een eigen "ja" van de eigenaar. Er is maar één ontwikkeltaak tegelijk. Alles blijft PAPER/DEMO.

Dit document legt alleen de richting vast en stelt een volgorde voor. Het is geen ontwerp. De regels,
velden, grenzen, toetsen en scripts legt elke stap uit hoofdstuk 5 vast in haar eigen PR. Wat hieronder
over die onderdelen staat, is een voornemen en nog geen regel.

Dit voorstel verandert niets aan `docs/holdout-voorstel.md`. Voor de kluis, de rondes, de bevestiging en
het foutbudget gelden de regels van dat voorstel. Dit document haalt er niets af en herhaalt ze niet.

## 1. Aanleiding

De bron is één historische PAPER-replay van 13 december 2026: de code van `main` op commit `b8e1002`, seed
1, de 16 valutaparen van de bot, uurkoersen van 2019 tot en met 2025, en de wisselregels uit
`docs/replay-strategiewissels.md` (protocol versie 2). De uitkomsten en de rekenscripts staan op de Mac
van de eigenaar, buiten de repo. Wat hieronder staat, komt uit de verslagen daarvan.

- De replay verloor: $10.000 werd $2.842, over 3.009 trades.
- Geen enkele regel die het lab inzette, liet een aantoonbaar voordeel zien, ook vóór kosten niet.
- Ook zonder enige kosten bleef het resultaat per trade negatief.
- Een geheugen van mislukte strategieën, vooraf vastgelegd en getoetst (5 maten, 29 toetsen), liet niets
  significants zien. Een klein effect is daarmee niet uitgesloten.

**Grenzen van deze bron:** één run met één seed, en een kleiner lab dan de bot (zie de beperkingen in
`docs/replay-strategiewissels.md`). Er was geen controlegroep van willekeurige regels. "Het lab kiest
slecht" en "er valt niets te kiezen" zijn daardoor niet te scheiden. 2019–2025 is ontwikkeldata. De replay
vond dus geen voordeel; ze bewijst niet dat er geen is.

## 2. Het idee

Een geheugen van mislukte strategieën wees in de replay geen goede strategie aan. Dit voorstel legt het
geheugen daarom op het niveau van onderzoek: wat is al getoetst, waarom faalde het, en welke vraag is
daarom als volgende de moeite waard?

Daarvoor komen vier onderdelen. Ze komen alle vier in `research/`, buiten de bot. De bot, het lab in de
bot en de autopilot lezen ze niet.

1. **Een faalregister:** van elke gestarte toets één vermelding, met een vaste reden als ze faalde. Een
   vermelding wordt nooit veranderd, en alle pogingen tellen mee.
2. **Stuurregels:** vooraf vastgelegd wat een onderzoeksrichting sluit en wat haar weer opent. Het
   voornemen is streng: een richting gaat alleen dicht na een vooraf geplande toets die een voordeel dat
   ertoe doet uitsluit. Een uitslag die al bekend is, sluit nooit een richting.
3. **Een plancontrole:** elke nieuwe onderzoekstaak heeft vóór de run een plan.
4. **Een vraaglijst:** een script toont de toegestane volgende vragen. De eigenaar kiest.

Stap 4 en 5 uit hoofdstuk 5 werken deze onderdelen uit. Tot dan sluit dit voorstel niets.

## 3. Ongeziene data beschermen

Dit hoofdstuk gaat over de kluis uit `docs/holdout-voorstel.md`. Dit voorstel haalt niets van de regels
daarvan af. Het stelt voor onderzoek strengere regels voor dan regel 6 in hoofdstuk 3 van dat voorstel.
Zolang een ronde of bevestiging loopt, en dat is in dit voorstel tot haar uitslag is vastgelegd, geldt:

1. Onderzoeksscripts lezen geen koersen vanaf T. De bar op T hoort daarbij.
2. Die koersen staan buiten bereik van de onderzoekscontainers op de server.
3. Niemand, ook geen AI-agent, rekent een tussenstand uit van een vastgelegde regel op die koersen.

De toets van een ronde of bevestiging zelf valt hier niet onder. De bot, met zijn lab, papieren handel en
scherm, ook niet. Daarvoor geldt het holdout-voorstel. Een backtest die iemand zelf op het scherm start,
valt wel onder punt 3.

Het faalregister stuurt de bot niet: het lab en de autopilot lezen het nooit. Dit voorstel zet geen
onderzoeksideeën in een kluisronde.

Stap 7 uit hoofdstuk 5 werkt deze drie punten uit. Punt 1 en 2 krijgen tests die laten zien dat ze werken.
Punt 3 wordt een afspraak voor mensen en AI-agents; een test kan die niet afdwingen. Tot die stap is
samengevoegd, zijn de drie punten een voornemen.

## 4. Wat we niet doen

- Geen nieuwe regel "vermijd wat faalde" in het lab of de autopilot.
- Niets afstellen of "bevestigen" op 2019–2025. Patronen uit de replay zijn alleen ideeën voor nieuwe
  data.
- Geen lagere kostenaannames om een signaal te laten slagen.
- Geen tweede kluis en geen tweede foutbudget naast die van het holdout-voorstel.

Bevindingen uit de replay over de bot zelf zijn geparkeerd. Elke wijziging aan de bot vraagt een eigen PR,
een Codex-review en een uitdrukkelijke "ja" van de eigenaar.

## 5. Stappen

Eén ding tegelijk, in deze volgorde. Alleen stap 3 is al goedgekeurd en mag eerder komen: de eigenaar
keurde fase 1 van het holdout-voorstel goed op 7 december 2026 (taak R-12 van de devloop, buiten deze
repo).

| # | Wat | Verandert de bot? |
| --- | --- | --- |
| 1 | Dit voorstel als document in `docs/` | Nee |
| 2 | Onderzoeksvraag 1: klopt het nulpunt van de rekenmotor? | Nee |
| 3 | Fase 1 van het holdout-voorstel: scripts en generale repetitie | Nee |
| 4 | Het faalregister, met de bestaande uitslagen erin | Nee |
| 5 | Stuurregels, plancontrole en vraaglijst | Nee |
| 6 | Fase 2 van het holdout-voorstel: de bot bewaart koersen en spreads | **Ja** |
| 7 | De drie punten uit hoofdstuk 3, met tests voor punt 1 en 2 | Niet de bot zelf, wel de onderzoeksrunner op de server |
| 8 | Fase 3 van het holdout-voorstel: het datumslot en de start van ronde 1 | **Ja** |

Voor stap 3, 6 en 8 gelden daarbij de regels van het holdout-voorstel.

Onderzoeksvraag 1 komt vóór ronde 1 van de kluis. De replay verloor ook zonder kosten (hoofdstuk 1). Vraag
1 controleert eerst of de rekenmotor zelf geen verlies inbouwt. Latere onderzoeksvragen komen elk als
eigen stap.

## 6. Wat de eigenaar beslist

| # | Beslissing | Wanneer |
| --- | --- | --- |
| 1 | Akkoord met de richting: mislukkingen sturen de volgende onderzoeksvraag, niet de trades | Bij het samenvoegen van dit document |
| 2 | Elke volgende stap en elke onderzoeksvraag | Apart, met een eigen PR, review en "ja" |
| 3 | Elk gebruik van echte koersdata voor een onderzoeksvraag, en elke kopie van de server | Apart, vooraf |
| 4 | Elke wijziging aan de bot | Apart, met een eigen PR, review en "ja" |
| 5 | Welke onderzoeksvraag als volgende komt | Steeds opnieuw |
