# Voorstel: een echt onafhankelijke eindtoets voor het lab

**Status:** voorstel van 1 december 2026. **Er is niets van gebouwd.** Hoe het lab en de autopilot
kiezen, is niet veranderd. Elke fase hieronder krijgt een eigen PR en een eigen "ja" van de
eigenaar. Alles blijft PAPER/DEMO.

| Vraag uit de opdracht | Antwoord |
| --- | --- |
| Welke data mag het lab gebruiken voor evolutie? | 2.2 |
| Welke data mag rangschikking en selectie beïnvloeden? | 2.2 |
| Welke data blijft ongezien tot de eindtoets? | 2.1 en 2.2 |
| Hoe voorkomen we overfitting door herhaald testen? | 3 |
| Hoe voorkomen we indirecte selectie op de holdout? | 4 |
| Hoe voeren we dit gefaseerd in zonder oude resultaten verkeerd te lezen? | 5 en 6 |

## In het kort

1. Het laatste datadeel (de "holdout") kiest nu mee. Het is dus geen onafhankelijk bewijs. Met de
   bestaande data is dat niet meer te herstellen: wat gezien is, wordt niet meer ongezien.
2. **Voorstel:** leg vooraf een groep van acht regels vast, precies de acht die de autopilot zelf
   zou kiezen. Toets die groep daarna **één keer**, op koersen die bij het vastleggen nog niet
   bestonden. Die periode heet hieronder de **kluis**.
3. Zolang een ronde loopt, krijgt het lab geen enkele candle van na het vastleggen.
4. De hoofdtoets gaat over de **groep**. Eén regel maakt ongeveer 12 trades per maand. Een voordeel
   van 0,2R per trade aantonen kost dan ongeveer 69 maanden. Met de groep kost het ongeveer 11.
5. Er komen hooguit vier rondes. Samen mogen die hooguit 5% kans geven dat een groep zonder
   voordeel slaagt; fase 1 moet aantonen dat dit klopt. Elke periode telt één keer. Er zijn geen
   tussenstanden.
6. De invoering gaat in fasen. Tot en met fase 4 beslist de uitslag nergens over. Ook een geslaagde
   toets maakt de bot niet geschikt voor echt geld.

Verwacht niet dat ronde 1 slaagt. In de enige onafhankelijke controle tot nu toe verloren de beste
regels (zie 1.2).

## 1. Wat er nu misgaat

### 1.1 Waar het laatste datadeel meekiest

Het lab deelt elke koersreeks in drie stukken: 60% oefenen, 20% rangschikken en 20% "holdout". De
evolutie rekent haar `fitness` alleen met het eerste stuk uit. Maar het laatste stuk telt op deze
plekken mee:

| # | Plek in de code | Wat het laatste stuk daar doet |
| --- | --- | --- |
| 1 | `gates()` in `lab.ts` | Een regel heet alleen `robust` met winst en minstens 20 trades op het laatste stuk |
| 2 | `scoreGenome()` in `lab.ts` | `breadth` (op hoeveel paren een regel wint) telt het middelste en laatste stuk samen |
| 3 | `leaderboardOrder()` en `addToHof()` | `robust` staat bovenaan en bepaalt zo wie op de ranglijst blijft |
| 4 | `parents()` en `breed()` | De ranglijst levert ouders, dus het laatste stuk stuurt ook de evolutie |
| 5 | `Autopilot.eligible()`, `sync()` en `maybeSwap()` | `robust` wordt als eerste gekozen; in strikte modus zelfs alleen `robust` |
| 6 | `checkLessonOnHistory()` | Een les wordt gecontroleerd op het middelste en laatste stuk |
| 7 | `loadResearch()`, elke dag | Het venster van 18.000 candles schuift op. Een nieuwe candle zit na ongeveer zeven maanden in het middelste stuk, en nog eens zeven maanden later in het oefenstuk |
| 8 | Het dashboard | Mensen zien de kolom en kiezen mee. Op 30 november 2026 was de vraag om op de zes groene regels verder te bouwen |

Daarnaast lopen trades over de grenzen heen. Van de 24 vastgelegde regels eindigen 13 van de 5.254
trades uit het oefenstuk en 48 van de 1.665 uit het middelste stuk pas in het volgende stuk. Hun
uitkomst hangt dus af van koersen uit dat volgende stuk. De langste trade duurde 99 dagen.

### 1.2 Hoe groot het probleem is

- **Op jaren die het lab nooit zag** (12 paren, september 2010 tot en met september 2023) verloren
  de zes beste regels, allemaal met een plus op de holdout, samen **0,090R per trade** (6.811
  trades, t = −4,4 over weken). Geen van de 24 vastgelegde regels haalde zijn grens, en 42% van
  de willekeurige regels met genoeg trades deed het minstens zo goed als de zes. Plan en uitslag
  staan in `research/README.md`.
- **Op koersen die zeker geen voordeel bevatten** (een willekeurige wandeling) heeft elke regel die
  het lab `robust` noemt, winst op de holdout. Dat is een eis om zo te heten. In de meting hieronder
  waren dat 14 regels: gemiddeld +0,89R per trade op het oefenstuk, +0,96R op het middelste stuk en
  **+0,39R op de holdout**. Op een volgend stuk dat niemand had gezien, was het **−0,17R** (1.020
  trades), met maar 3 van de 14 regels boven nul.
- Het lab had op 30 november 2026 ongeveer **4,9 miljoen** pogingen gedaan (niet allemaal met een
  andere regel). Bij zoveel pogingen zijn er vrijwel zeker regels die op alle drie de stukken
  alleen door geluk winst maken.

### 1.3 Welke data al gebruikt is

| Data | Gebruikt voor | Mag nog dienen als |
| --- | --- | --- |
| cTrader-uurcandles, 16 paren, vanaf eind december 2023 | Evolutie, rangschikking en holdout van het lab | Ontwikkeldata |
| CSV-bestanden, 16 paren, 12 februari 2024 tot en met 27 november 2026 | Het lab, tests, proeven en de metingen hieronder | Ontwikkeldata |
| IC Markets, uurcandles van 12 paren, 2010 tot en met september 2023 | De controle van 30 november, en veel andere onderzoeken | Extra ontwikkelcontrole, nooit eindtoets |
| Alle andere data in `research/`, ook van na september 2023 | Onderzoek | Ontwikkeldata |
| **Candles van na het vastleggen van een ronde** | Die bestaan dan nog niet | **De enige echte eindtoets** |

Ook oude jaren die het lab zelf niet heeft gezien, zijn niet onafhankelijk meer. Mensen, AI en het
onderzoek hebben er al conclusies uit getrokken, en die kunnen nieuwe keuzes sturen.

## 2. Het ontwerp

### 2.1 De tijdlijn van een ronde

```
 ontwikkeldata (tijdens de ronde vast)      T          geen candle hiervan naar het lab
|--- A 60% ---|--- B 20% ---|--- C 20% ---|| rust: 2 weken |-------- kluis: 50 weken --------| één toets
```

A is het oefenstuk, B het rangschikstuk en C het laatste stuk (nu "extra controle").

- **T** is een vooraf afgesproken vrijdag om 17:00 New Yorkse tijd, als de markt sluit.
- De ontwikkeldata is een **vaste momentopname** van het venster tot T. De hele ronde verandert
  die niet. Een schuivend venster zou aan de voorkant krimpen en dagelijks andere scores geven.
- De **rustperiode** telt nergens mee. Een week lijkt een beetje op de week ervoor (gemeten
  correlatie 0,16; met nog eerdere weken licht negatief). Ook is er zo tijd om de ronde openbaar
  vast te leggen vóór de eerste candle die telt.
- Er loopt nooit meer dan één ronde of bevestiging tegelijk. Na de uitslag worden de rustperiode
  en de kluis ontwikkeldata.
- Trades die op T open zouden staan, tellen niet. Elke regel begint de kluis zonder positie, en
  alleen een trade met zijn **signaalcandle** in de kluis telt. De indicatoren mogen eerdere
  candles gebruiken, want die waren op dat moment bekend. Wat aan het eind nog open staat, sluit
  op de laatste candle, net als in de backtest.

### 2.2 Welke data mag waarvoor

Dit beantwoordt de eerste drie vragen uit de opdracht.

| Data | Evolutie | Rangschikken en kiezen | Eindtoets |
| --- | --- | --- | --- |
| **A**: oefenstuk van de ontwikkeldata | **Ja** | **Ja** | Nee |
| **B**: rangschikstuk van de ontwikkeldata | Nee¹ | **Ja** | Nee |
| **C**: laatste stuk van de ontwikkeldata ("extra controle") | Nee¹ | **Ja**, zoals nu | Nee |
| Papieren resultaten tot T | Nee¹ | **Ja**, via de bank en lessen, zoals nu | Nee |
| Papieren resultaten na T | Nee¹ | Alleen voor wat er nu handelt en voor een volgende ronde | Nee |
| Candles in de rustperiode | **Nee** | **Nee** | **Nee** |
| Candles in de kluis | **Nee** | **Nee** | **Ja, één keer** |

¹ Nu sturen B en C ook de evolutie, via de ranglijst-ouders. De bank haalt bovendien regels uit het
lab. Voor de eindtoets is dat geen probleem: dit alles is ontwikkeldata, of het bereikt alleen een
volgende ronde. Tot fase 6 blijft dat zo. Daarna gebruikt de evolutie alleen A, en worden B en C
samen het stuk om te rangschikken en te kiezen. Dat is een andere manier van kiezen en krijgt dus
een eigen ronde.

Het lab krijgt geen candle uit de rustperiode of de kluis, ook niet via CSV-bestanden of de live
reeks. De **papieren handel** gebruikt die koersen wel: zonder live koersen kan de bot niet
handelen. De groep en de toets liggen dan al vast, dus dat kan hun uitslag niet meer sturen.

### 2.3 Wat er bij T wordt vastgelegd

Een script maakt op een kopie van de status één bestand: `research/holdout/ronde-1.json`. Dat moet
in de openbare repository staan **voordat de kluis begint**. Het bewijs is het tijdstip waarop
GitHub de push ontving, want de datum in een commit is zelf in te stellen. Is het bestand te laat,
dan gaat de ronde niet door. Er is dan niets getoetst, dus dat kost geen budget. In het bestand
staan:

- de acht volledige regels met hun id, precies zoals `Autopilot.sync()` ze kiest als alle plekken
  vrij zijn. Niemand kiest of wisselt met de hand;
- hoe ze zijn gekozen: naam en modus van de methode (nu `selectie-1`, modus `explore`), de
  identiteit van de ontwikkeldata (`dataId`), het aantal geprobeerde regels en de Git-commit;
- waarmee ze worden beoordeeld: `SCORE_RULES`, alle score-instellingen (`settingsId`) en het
  kostenmodel;
- de paren, het tijdframe en de koersbron, zonder rekeningnummer of andere persoonlijke gegevens;
- T, het begin en het einde van de kluis, en alle eisen uit 2.4;
- een **controlegroep** van 200 willekeurige regels: de startwaarde van het toeval en de volledige
  regels. Voor deze regels gelden op de ontwikkeldata dezelfde minimumaantallen trades;
- welk deel van het foutbudget deze ronde gebruikt en wat er al op is;
- de SHA-256 van dit alles en van het bestand van de vorige ronde, zodat een ronde niet ongemerkt
  kan verdwijnen of veranderen.

### 2.4 De toets

Na de einddatum draait één los script, net als eerder `labcheck.ts`. Het gebruikt een schone kopie
van de vastgelegde commit en draait **niet in de bot**.

**De ene hoofdvraag:** maken de acht regels samen winst na alle kosten?

- Tel per week de R van alle getelde trades op. Elke week telt, ook een week zonder trades.
- Toets eenzijdig met een foutkans van **1,25%** of het weekgemiddelde boven nul ligt. Bij 50 weken
  betekent dat t ≥ 2,312. Dezelfde grens geldt met Newey-West-fouten (vertraging 4), die rekening
  houden met samenhang tussen weken. **Beide moeten slagen.**

Daarnaast moet alles hieronder kloppen. Deze eisen kunnen de toets alleen strenger maken, dus daar
is geen extra foutbudget voor nodig:

1. Minstens 500 trades, en van alle 16 paren volledige koersen over de hele kluis. Anders is de
   uitslag **niet te beoordelen**. Dat telt als niet gehaald, en de periode is gebruikt.
2. De hoofdvraag rekent met de kosten van het lab plus de gemeten spread per uur en de rente per
   nacht, zoals in `labcheck.py`. Ontbreken die gegevens, dan is de ronde niet te beoordelen. Met
   **dubbele spread** moet het gemiddelde ook boven nul liggen.
3. Het gemiddelde ligt in beide helften boven nul.
4. Het blijft boven nul zonder de beste trade, zonder het beste paar en zonder de beste regel (elk
   apart). Zo kan één uitschieter het niet dragen. Bij de controle van 30 november hing de winst
   van twee regels af van één trade.
5. Het gemiddelde ligt hoger dan dat van de controlegroep.

**Losse regels** tellen alleen als de groep slaagt. Dan geldt de correctie van Holm over de acht
regels, ook bij 1,25%. Met ongeveer 12 trades per maand is een uitslag per regel zelden mogelijk:
het voordeel zou ongeveer 0,5R per trade moeten zijn.

### 2.5 Hoelang een ronde moet duren

Gemeten met `research/holdout_power.ts` op de 24 vastgelegde regels en de 16 echte koersbestanden.
Deze data is al gebruikt. Daarom komen alleen het **aantal** trades en hun **spreiding** hieruit,
nooit het gemiddelde resultaat.

| Gemeten | Eén regel (mediaan) | Groep van acht |
| --- | --- | --- |
| Trades per maand | 12 (van 4 tot 18) | 83 |
| Spreiding per trade | 1,21R | 1,13R |
| Extra onzekerheid doordat trades in dezelfde week samenhangen (factor in de variantie) | 1,54 | 3,03 |

Hoeveel maanden zijn nodig voor 80% kans om een echt voordeel te zien? Dit is een benadering:

| Echt voordeel per trade | Groep (1,25%) | Losse regel (1,25% gedeeld door acht) |
| --- | --- | --- |
| 0,05R | 177 maanden | 1.098 maanden |
| 0,10R | 44 maanden | 275 maanden |
| 0,15R | 20 maanden | 122 maanden |
| 0,20R | 11 maanden | 69 maanden |

Hieronder staat hoe vaak de weektoets slaagt, per geval gemeten op 20.000 nagebootste perioden. Die
zijn opgebouwd uit blokken van vier echte weken, met een bekend voordeel. De extra eisen 1 tot en
met 5 zitten hier **niet** in. Die verlagen de kans nog.

| Echt voordeel per trade | 50 weken | 102 weken |
| --- | --- | --- |
| **geen (onterecht geslaagd)** | **1,4%** | **1,1–1,3%** |
| 0,05R | 7–8% | 11–13% |
| 0,10R | 23–24% | 45–49% |
| 0,15R | 51–53% | 85–87% |
| 0,20R | 81–82% | 99% |

Twee waarden: de laagste is met Newey-West, de hoogste met de gewone weektoets. De foutkans van
1,4% is iets hoger dan de bedoelde 1,25%. De generale repetitie in fase 1 moet laten zien of de
volledige toets op hooguit 1,25% uitkomt. Zo niet, dan wordt de grens strenger **voordat** ronde 1
begint.

**Advies: 12 maanden** (2 weken rust en 50 weken kluis). Dat is lang genoeg om een groot voordeel
te zien. Een klein voordeel blijft waarschijnlijk onzichtbaar, dus *niet gehaald* betekent niet
*bewezen geen voordeel*. Een ronde van 24 maanden ziet kleinere voordelen, maar dan duurt het
antwoord ook twee keer zo lang. Nog meer regels toevoegen helpt weinig: hun trades lijken op
elkaar, zoals de factor 3,03 laat zien.

### 2.6 Wat een uitslag betekent

| Uitslag | Betekenis |
| --- | --- |
| **Loopt** | Er wordt niets berekend of getoond over resultaten. Alleen de datums en of de koersen volledig zijn |
| **Niet gehaald** of **niet te beoordelen** | Geen bewijs van een voordeel. Deze periode wordt nooit opnieuw gebruikt als toets |
| **Gehaald in één periode** | Een aanwijzing. **Dezelfde** acht regels gaan ongewijzigd nog een periode van 12 maanden in. Die begint na de uitslag, met een nieuwe T en een nieuwe rustperiode. Daar geldt eenzijdig 5%, met alle eisen uit 2.4 |
| **Bevestigd in twee perioden** | Onafhankelijk bewijs voor deze regels, deze kosten en die markt. **Nog steeds geen reden om met echt geld te handelen** |

Het scherm wordt nooit groen voor een toets die loopt, niet gehaald is of pas één periode gehaald
is.

## 3. Herhaald testen voorkomen

Zonder voordeel slaagt één toets in 1,4% van de gevallen. Vaker proberen maakt dat snel erger, ook
zonder kwade bedoelingen:

| Zonder enig voordeel | Kans dat er minstens één keer ten onrechte iets slaagt |
| --- | --- |
| Eén keer toetsen, op het eind | 1,4% |
| Elke week kijken vanaf week 10 en stoppen bij de eerste plus | **8,5%** |
| 5 onafhankelijke pogingen | 7,3% |
| 20 onafhankelijke pogingen | **24,1%** |
| 100 onafhankelijke pogingen | **74,6%** |

Daarom gelden deze regels:

1. **Eén blik.** Vóór de einddatum weigert het script te rekenen. Daarna ook als er al een uitslag
   van die ronde is.
2. **Eén periode hoort bij één ronde.** Na de uitslag is de kluis open en voortaan ontwikkeldata.
   Alleen een bevestiging (2.6) toetst dezelfde regels opnieuw, op een **nieuwe** periode.
3. **Een vast foutbudget:** hooguit vier rondes van 1,25%, samen 5% (zie ook 2.5). Een bevestiging
   kost geen extra budget, want die komt alleen na een geslaagde ronde, en beide perioden moeten
   slagen.
4. **Alles telt.** Een gestopte, mislukte of ongeldige ronde gebruikt ook haar periode en haar deel
   van het budget. Alle acht regels blijven meetellen, ook als de autopilot ze uitzet.
5. **Nooit opnieuw na een fout.** Zit er een fout in de data of berekening nadat een uitslag bekend
   is, dan heet een herberekening *herstelmeting*. Die kan nooit als geslaagd tellen.
6. **Ook onderzoek telt.** `research/` mag koersen van na T niet gebruiken om regels te kiezen of te
   beoordelen. Elk ander gebruik wordt vooraf in hetzelfde register gezet. Het krijgt geen label
   *onafhankelijk* en mag niets veranderen aan een lopende ronde.
7. **Is het budget op, dan stopt het.** Een nieuw programma vraagt een schriftelijk besluit van de
   eigenaar. Daarin staan alle eerdere rondes, ook de mislukte.

## 4. Indirecte selectie op de kluis voorkomen

| Route | Slot | Hoe we dat bewijzen |
| --- | --- | --- |
| Candles bereiken het lab via cTrader, CSV-bestanden, de live reeks of de simulator | Eén afkapping op T, op de **enige** plek waar het lab van de bot data krijgt (`labIn({ type: 'data' })` in `bot/main.ts`) | **Invloedtest:** verander, verwissel of verwijder alle candles na T. Bij dezelfde startwaarde blijven scores, ranglijst, ouders, `dataId`, lessen en keuzes tot op de laatste bit gelijk |
| Het venster schuift dagelijks | Een vaste momentopname voor de hele ronde, met een controlecode | Na verversen, herstarten en opnieuw verbinden is de `dataId` gelijk |
| Een fout in de afkapping valt niet op | Een herkenbaar patroon dat elke trade wint, maar alleen **na** T bestaat | **Kanarietest:** het lab mag het patroon niet vinden. Zonder de afkapping moet dezelfde test falen |
| De uitslag komt terug in het lab of de autopilot | Een los script en een los bestand, buiten `data/`. De bot laadt dat nooit | Een test faalt als `src/` of `bot/` de module of het uitslagbestand gebruikt |
| Iemand ziet een tussenstand en grijpt in | Er worden geen tussenstanden berekend of getoond; groep, einde en eisen liggen vast | Tests: het script weigert te vroeg, dubbel en na elke wijziging van het vastgelegde bestand |
| Papieren resultaten van dezelfde regels blijven zichtbaar | Dat is niet te verbergen. De bot kan zo'n regel uitzetten, maar de toets telt hem altijd mee | Test: een regel op de bank of buiten de ranglijst blijft in de uitslag |
| Verliezers verdwijnen stil | Het bestand van elke ronde bevat de controlecode van het vorige, en staat in de openbare Git-geschiedenis | Tests: een aangepaste, ontbrekende of verwisselde ronde wordt geweigerd |
| Iemand kiest met de hand de beste acht | Een script neemt de keuze van de echte `Autopilot.sync()` over | Test: het script kiest exact dezelfde acht als de autopilot |
| Regels, kosten of berekening veranderen tijdens de ronde | De toets draait vanaf de vastgelegde commit. `SCORE_RULES`, instellingen en regels moeten gelijk zijn | Tests: elk verschil maakt de ronde ongeldig |
| Trades lopen over een grens | De regels uit 2.1. Binnen de ontwikkeldata komt er in fase 6 ruimte tussen de stukken | Tests met een signaal net vóór, op en net na elke grens |
| De broker corrigeert oude candles | De bot bewaart elke week de gesloten candles, zonder resultaten | Verschilt de historie aan het eind van dit archief, dan is de ronde niet te beoordelen |

**Geen enkel slot bewijst dat niemand ooit heeft gekeken.** Iedereen kan live koersen zien en
terugkijken. Het bewijs is dat de regels en eisen al openbaar vaststonden voordat die koersen
bestonden. De sloten beschermen tegen fouten en maken omwegen zichtbaar.

## 5. Invoering in fasen

| Fase | Wat er gebeurt | Verandert de keuze van strategieën? | Klaar als | Terug te draaien door |
| --- | --- | --- | --- | --- |
| **0** (gedaan) | Eerlijke namen en een geluksgrens (PR #8), en dit voorstel | Nee | – | – |
| **1** | Alleen scripts, geen wijziging in de bot: vastleggen, toetsen en een **generale repetitie** op nagemaakte koersen | Nee | Alle tests uit 4 over het vastleggen en toetsen slagen. Op minstens 10.000 perioden zonder voordeel slaagt de volledige toets in hooguit 1,25% van de gevallen. Met voordeel klopt de slagingskans | De scripts te verwijderen |
| **2** | De bot bewaart gesloten candles en de spread per uur in een archief. Die spread wordt van deze broker nu nog niet bewaard. Het scherm toont dat er nog geen ronde loopt | Nee | Het archief is na een herstart of storing volledig. Het gebruikt geen account- of resultaatgegevens | Het archief uit te zetten |
| **3** | Het datumslot met een vaste momentopname, en de **start van ronde 1** | **Ja:** de manier van kiezen blijft gelijk, maar het lab ziet tijdens de ronde geen nieuwe candles | De invloed- en kanarietest slagen, ook met de echte gebouwde bot. De uitrol is vooraf geoefend op een kopie van de data | Het slot uit te zetten. De nieuwe `dataId` maakt alle scores ongeldig en de lopende ronde vervalt. Haar periode en budget zijn gebruikt |
| **4** | Ronde 1 loopt 12 maanden, gevolgd door één toets en een openbaar verslag | Nee | Het verslag bevat alle acht regels, de controlegroep en alle eisen, ook als de ronde niet gehaald is | Niet van toepassing |
| **5** (keuze) | De uitslag als **extra eis** om van proef naar actief te gaan | **Ja**, alleen strenger | Tests tonen aan dat er niets vaker mag, en dat geen enkele risicolimiet hoger wordt | De extra eis uit te zetten |
| **6** (keuze) | Een betere manier van kiezen, `selectie-2`: de evolutie gebruikt alleen A en krijgt geen ouders van de ranglijst. B en C worden samen het keuzestuk, dus er is geen aparte "extra controle" meer. Tussen A en het keuzestuk komt ruimte voor lopende trades | **Ja** | Een nieuwe `SCORE_RULES` en een eerlijke vergelijking op ontwikkeldata | Terug naar `selectie-1`. Alle scores worden dan opnieuw berekend |

Fase 2, 3, 5 en 6 veranderen de bot. Elk daarvan vraagt dus een aparte toestemming voor samenvoegen
en voor uitrol, met vooraf een back-up. Fase 6 kan alleen **tussen** rondes. Een nieuwe manier van
kiezen krijgt altijd een nieuwe ronde uit hetzelfde budget van vier.

## 6. Bestaande resultaten niet verkeerd lezen

1. **Alles van vóór de eerste ronde is en blijft niet onafhankelijk.** Oude resultaten worden nooit
   omgezet of met terugwerkende kracht vastgelegd. Het register begint leeg.
2. **`robust` betekent niet getoetst.** De bestaande kolom blijft *Extra controle* heten. De nieuwe
   uitslag heet *Eindtoets* en krijgt een eigen type, bestand en plek op het scherm. Geen veld
   bevat beide.
3. De opgeslagen namen `hold` en `robust` blijven. Zo blijven oude data en oudere terminals werken,
   zonder dat ze een nieuwe betekenis krijgen.
4. **Scores van voor en na het slot worden nooit vergeleken.** Andere koersen geven een andere
   `dataId`. Door PR #7 vervallen oude scores dan vanzelf en wordt alles opnieuw berekend. Het
   scherm toont tot welke datum het lab koersen ziet.
5. **Papieren resultaten zijn geen eindtoets.** De strategieën die nu handelen, zijn overgebleven
   nadat verliezers waren uitgezet. Alleen kijken naar wat er over is, geeft een te mooi beeld. Er
   zijn bovendien te weinig trades en de instellingen zijn onderweg veranderd.
6. **De controle van 30 november blijft zoals hij is:** gesloten en niet geslaagd. Die regels krijgen
   geen tweede kans op dezelfde jaren.
7. **Elk verslag noemt alles:** hoeveel rondes zijn gestart, gestopt, afgerond en gehaald, het
   gebruikte budget en hoeveel regels het lab had geprobeerd.

## 7. Wat dit niet oplost

- **Kleine voordelen blijven onzichtbaar.** Om 0,05R per trade te zien, zijn volgens deze meting
  ongeveer 15 jaar nodig.
- De getallen over duur en kansen komen uit regels die op dezelfde koersen zijn gekozen. In de
  kluis kunnen de trades, spreiding en samenhang anders zijn. Daarom tellen het minimumaantal
  trades en de strenge uitslag *niet te beoordelen*.
- Een backtest is geen echte uitvoering. Requotes, gedeeltelijke uitvoering en een omrekenkoers die
  door de tijd verandert, zitten er nog niet in.
- Ook een geslaagde toets zegt alleen iets over deze regels, kosten en periode. De markt kan
  veranderen.
- Mensen kunnen afspraken breken. Het openbare register voorkomt dat niet, maar maakt het
  controleerbaar.

## 8. Wat de eigenaar moet beslissen

| # | Vraag | Advies |
| --- | --- | --- |
| 1 | Fase 1 bouwen? Die verandert niets aan de bot | Ja |
| 2 | Hoelang duurt een ronde: 12 of 24 maanden? | 12 maanden |
| 3 | In fase 3 het datumslot gebruiken? Alleen vooraf vastleggen is voor de groep ook geldig. Maar dan ziet het lab de nieuwe candles wel, en het dashboard kan laten zien hoe de vastgelegde regels het doen. Dan is de data niet volledig ongezien | Ja, met slot |
| 4 | Het foutbudget: vier rondes van 1,25% | Ja |
| 5 | Fase 5 (uitslag als extra eis) en fase 6 (`selectie-2`) | Pas beslissen na de uitslag van ronde 1 |

Zonder besluit verandert er niets. De eigenaar kan er ook voor kiezen om geen eindtoets in te
voeren. Dan blijft de conclusie: **er is geen onafhankelijk bewijs.**

## Bijlage: hoe dit is gemeten

De metingen in 1.1, 2.1, 2.4, 2.5 en 3 komen uit `research/holdout_power.ts`, net als de proef op
nagemaakte koersen in 1.2. De overige resultaten in 1.2 komen uit `research/README.md` en uit de
reservekopie van 30 november 2026. Het script gebruikt de backtester van de bot en laat de echte
`Autopilot` de acht regels kiezen. Het stopt als een van de 24 regels een ander aantal trades of
een ander totaal geeft dan het lab. Het verandert niets. Er is geen koers van na 27 november 2026
gebruikt.

```bash
npx vite build --ssr research/holdout_power.ts --outDir /tmp/holdout-power
node /tmp/holdout-power/holdout_power.js power research/labcheck_rules.json <map met de 16 CSV-bestanden>
node /tmp/holdout-power/holdout_power.js noedge 6 3000
```

- De 24 regels staan in `research/labcheck_rules.json`. De 16 bestanden lopen van 12 februari 2024
  tot en met 27 november 2026 en staan niet in de repository.
- De tabel met maanden gebruikt de normale benadering: `((z_fout + z_80%) × spreiding / voordeel)²
  × samenhangfactor / trades per maand`.
- De tabel met slagingskansen haalt eerst het gemiddelde uit de echte weken en voegt daarna een
  bekend voordeel toe. Zo blijven het aantal trades per week en uitschieters behouden. Samenhang
  over meer dan vier weken verdwijnt gedeeltelijk.
- De rijen met 5, 20 en 100 pogingen gaan ervan uit dat pogingen onafhankelijk zijn. Regels die op
  elkaar lijken, tellen in werkelijkheid als minder pogingen.
- Bij de proef zonder voordeel zijn 16 onafhankelijke willekeurige wandelingen gebruikt, elk met
  10.000 uurcandles. Per startwaarde probeert het lab 3.000 regels op de eerste 80%. De laatste 20%
  ziet het lab niet. Echte valutaparen hangen wel met elkaar samen, dus deze proef laat alleen het
  effect van de selectie zien. Hij zegt niets over hoe groot dat effect op echte koersen is.
