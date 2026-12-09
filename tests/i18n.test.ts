import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { IN_DOUBT, NO_BROKER, ON_HOLD, TAKEN_OVER } from '../bot/feed';
import { PRECAUTION } from '../src/core/autopilot';
import { detectLang, hasTranslation, setLang, tr, trLines } from '../src/core/i18n';
import { dateTime } from '../src/core/format';

/** Technical tokens that are the same in Dutch. */
const SAME = new Set([
  'ATR', 'BB', 'EMA20', 'EMA50', 'EMA200', 'MACD', 'RSI 14', 'Stoch', 'LIVE', 'H-Ashi', 'SND', 'FX', 'NEONFX', 'NEONFX>',
  'NEONFX Terminal', 'NEONFX&gt;', 'EN', 'EUR/USD', 'EUR/USD · H1', 'MKT', 'VOL', 'Limit', 'Stop', 'buy eurusd', 'Shorts', 'Longs', 'Lots',
]);

function htmlTexts(): string[] {
  const html = readFileSync('index.html', 'utf8').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '');
  const out = new Set<string>();
  for (const m of html.matchAll(/>([^<>]+)</g)) {
    const t = m[1].replace(/\s+/g, ' ').trim().replace(/&amp;/g, '&');
    if (/[A-Za-z]{2}/.test(t)) out.add(t);
  }
  for (const m of html.matchAll(/(?:title|placeholder|aria-label)="([^"]+)"/g)) if (/[A-Za-z]{2}/.test(m[1])) out.add(m[1]);
  return [...out];
}

describe('Dutch translation', () => {
  afterEach(() => setLang('en'));

  it('covers every text in the page', () => {
    const missing = htmlTexts().filter((t) => !SAME.has(t) && !hasTranslation(t));
    expect(missing).toEqual([]);
  });

  it('is a no-op in English', () => {
    setLang('en');
    expect(tr('Order rejected')).toBe('Order rejected');
  });

  it('translates exact strings, patterns and strategy descriptions', () => {
    setLang('nl');
    expect(tr('Order rejected')).toBe('Order geweigerd');
    expect(tr('BUY LIMIT')).toBe('KOOP LIMIT');
    expect(tr('FX open · closes in 2h 05m')).toBe('FX open · sluit over 2u 05m');
    expect(tr('Risk guard: this trade risks 2.40% of equity (limit 2%). Reduce size or tighten the stop')).toBe(
      'Risk guard: deze trade riskeert 2.40% van de equity (limiet 2%). Verklein de positie of zet de stop krapper',
    );
    expect(tr('CLOSED #1002 GBP/USD -$1.40 (0.0 pips) · stop loss')).toBe('GESLOTEN #1002 GBP/USD -$1.40 (0.0 pips) · stop loss');
    expect(tr('EMA 20/50 cross · SL 2×ATR · no TP · exit on flip · London · skip high vol')).toBe(
      'EMA 20/50-kruising · SL 2×ATR · geen TP · uit bij omslag · Londen · geen hoge vol.',
    );
    expect(tr('AUTOPILOT benched RSI(8) 40/90 reversion · SL 3.7×ATR · no TP: 7 losses in a row')).toBe(
      'AUTOPILOT bankt RSI(8) 40/90-terugkeer · SL 3.7×ATR · geen TP: 7 verliezen op rij',
    );
    expect(tr('Avoid entries in the Asia session')).toBe('Vermijd instappen in de Azië-sessie');
    expect(tr('1.16002')).toBe('1.16002');
    expect(tr('Prices come from a simulator anchored to your last session. It is not a live market feed.')).toBe(
      'Koersen komen uit een simulator, verankerd aan je vorige sessie. Het is geen live marktfeed.',
    );
    expect(tr('something unknown')).toBe('something unknown');
  });

  it('translates every reason why a strategy is not swapped or chosen, also in a list', () => {
    setLang('nl');
    const d = 'EMA 10/50 cross · SL 1.5×ATR · TP 2R';
    const nl = 'EMA 10/50-kruising · SL 1.5×ATR · TP 2R';
    expect(tr(`The best candidate scores 0.74; it takes 2.86 to replace ${d} (2.21)`)).toBe(`De beste kandidaat scoort 0.74; er is 2.86 nodig om ${nl} (2.21) te vervangen`);
    expect(tr('AUTOPILOT skipped BUY EURUSD: lesson "Avoid trades against the 200 EMA", as a precaution until it is checked on the prices and costs of now')).toMatch(/: les "[^"]+", uit voorzorg tot hij is gecontroleerd met de koersen en kosten van nu$/);
    expect(tr('AUTOPILOT drops a lesson: Avoid trades against the 200 EMA. For a day it could not be checked on the prices and costs of now')).toMatch(/^AUTOPILOT laat een les vallen: [^.]+\. Een dag lang kon hij niet worden gecontroleerd met de koersen en kosten van nu$/);
    expect(trLines('  Avoid trades against the 200 EMA (waits for a new check)')).toMatch(/^  \D+200 EMA.* \(wacht op een nieuwe controle\)$/);
    expect(tr(PRECAUTION)).toMatch(/^Wacht op een controle met de koersen en kosten van nu\. .+ alleen uit voorzorg tegen$/);
    expect(tr('Replaced by a stronger candidate (score 3.00 vs 2.00, estimated from 37 validation trades)')).toBe(
      'Vervangen door een sterkere kandidaat (score 3.00 tegen 2.00, geschat uit 37 validatietrades)',
    );
    expect(tr('Replaced by a stronger candidate (score 3.00 vs 2.00)')).toBe('Vervangen door een sterkere kandidaat (score 3.00 tegen 2.00)');
    expect(tr('Not validated: no profit on the validation data; 3 validation trades (needs 40); profit factor 0.50 (needs 1.10)')).toBe(
      'Niet gevalideerd: geen winst op de validatiedata; 3 validatietrades (40 nodig); winstfactor 0.50 (1.10 nodig)',
    );
    expect(tr('Strict mode also asks for the last check: SQN 0.80 (needs 1.00); profitable on 2 of 5 pairs (needs 60%)')).toBe(
      'Strenge modus vraagt ook de extra controle: SQN 0.80 (1.00 nodig); winst op 2 van de 5 paren (60% nodig)',
    );
    expect(tr(`All places are taken: it takes a score of 2.60 to replace ${d}`)).toBe(`Alle plekken zijn bezet: er is een score van 2.60 nodig om ${nl} te vervangen`);
    expect(tr('AUTOPILOT drops a lesson: Avoid entries in the Asia session. History disagrees: those 45 trades made +3.1R in total')).toBe(
      'AUTOPILOT laat een les vallen: Vermijd instappen in de Azië-sessie. Historie spreekt het tegen: die 45 trades leverden in totaal +3.1R op',
    );
    expect(
      tr('Live: 10 trades averaged -0.90R vs 0.10R otherwise. History agrees: those 45 trades lost -3.1R in total. Checked again: History disagrees: those 40 trades made +1.0R in total'),
    ).toBe(
      'Live: 10 trades gemiddeld -0.90R tegen 0.10R anders. Historie bevestigt: die 45 trades verloren in totaal -3.1R. Opnieuw gecontroleerd: Historie spreekt het tegen: die 40 trades leverden in totaal +1.0R op',
    );
    expect(tr('AUTOPILOT skipped BUY EURUSD: the moment to enter was 22 minutes ago')).toBe('AUTOPILOT slaat over: KOOP EURUSD: het instapmoment was 22 minuten geleden');
    for (const s of [
      'AUTOPILOT holds back a swap: 1 strategies on probation have too few trades in history for a fair comparison',
      'There are more strategies than places, so none is replaced',
      'The leaderboard has no candidate now',
      'No strategy can make room: each has traded five times, is active or has an open position',
      '1 strategies on probation have no score on the prices in use yet',
      'No candidate fits beside the strategies that stay (the same bet, or a full family)',
      'Benched before, on its own results',
      'Leaving: waits for its position to close',
      `The same bet as ${d}`,
      'Its family already has its share of the places',
      'A place is free: it is among the next to be chosen',
      'All places are taken',
      'All places are taken. At most one strategy is replaced every ten minutes',
      'All places are taken. 1 strategies on probation have too few trades in history for a fair comparison',
      `Its score is high enough to replace ${d}, but the rules above it come first`,
      "No valid price for EURUSD: the account can't be valued, so no new orders",
      'No price to convert EURJPY with',
      'A stop loss or take profit must be a valid price',
    ])
      expect(tr(s)).not.toMatch(/\b(the|places|swap|price|with|replace|strategies|bet|waits)\b/i);
  });

  it('tells in plain Dutch where a saved state came from, and why the bot has no prices', () => {
    setLang('nl');
    expect(tr('NEONFX · The saved state is missing. Restored from neonfx-state.good.json of 2026-12-01T10:00:00.000Z, kept as /app/data/a.json: what happened after that is not in it')).toBe(
      'NEONFX · De bewaarde status ontbreekt. Hersteld uit neonfx-state.good.json van 2026-12-01T10:00:00.000Z, bewaard als /app/data/a.json: wat daarna is gebeurd, staat er niet in',
    );
    expect(
      tr("The saved state can't be used (the file is empty); it is kept as /app/data/a.json. neonfx-state.good.json can't be used (it is not a saved state); it is kept as /app/data/b.json. Restored from neonfx-state.json.tmp of 2026-12-01T10:00:00.000Z, kept as /app/data/c.json: what happened after that is not in it"),
    ).toBe(
      'De bewaarde status is onbruikbaar (het bestand is leeg) en blijft bewaard als /app/data/a.json. neonfx-state.good.json is onbruikbaar (het is geen bewaarde status) en blijft bewaard als /app/data/b.json. Hersteld uit neonfx-state.json.tmp van 2026-12-01T10:00:00.000Z, bewaard als /app/data/c.json: wat daarna is gebeurd, staat er niet in',
    );
    expect(
      tr('The saved state is missing. Restored from neonfx-state.good.json of 2026-12-01T10:00:00.000Z, kept as /app/data/e.json: what happened after that is not in it. neonfx-state.json.tmp is not used; it is kept as /app/data/c.json. neonfx-state.good.json.tmp is not used; it is kept as /app/data/d.json'),
    ).toBe(
      'De bewaarde status ontbreekt. Hersteld uit neonfx-state.good.json van 2026-12-01T10:00:00.000Z, bewaard als /app/data/e.json: wat daarna is gebeurd, staat er niet in. neonfx-state.json.tmp is niet gebruikt en blijft bewaard als /app/data/c.json. neonfx-state.good.json.tmp is niet gebruikt en blijft bewaard als /app/data/d.json',
    );
    expect(tr("The saved state is missing. neonfx-state.good.json can't be used (the account in it is missing or not valid); it is kept as /app/data/b.json. There is no good copy, so this is a new start. Kept here: b.json, c.json")).toBe(
      'De bewaarde status ontbreekt. neonfx-state.good.json is onbruikbaar (de rekening erin ontbreekt of klopt niet) en blijft bewaard als /app/data/b.json. Er is geen goede kopie, dus de bot begint opnieuw. Hier bewaard: b.json, c.json',
    );
    expect(
      tr('The saved state of 2026-12-01T10:00:00.000Z is older than neonfx-state.good.json of 2026-12-01T12:00:00.000Z; it is kept as /app/data/a.json. Restored from neonfx-state.good.json of 2026-12-01T12:00:00.000Z, kept as /app/data/b.json: what happened after that is not in it'),
    ).toBe(
      'De bewaarde status van 2026-12-01T10:00:00.000Z is ouder dan neonfx-state.good.json van 2026-12-01T12:00:00.000Z en blijft bewaard als /app/data/a.json. Hersteld uit neonfx-state.good.json van 2026-12-01T12:00:00.000Z, bewaard als /app/data/b.json: wat daarna is gebeurd, staat er niet in',
    );
    expect(tr("neonfx-state.good.json can't be used (the file is empty); it is kept as /app/data/a.json. neonfx-state.json.tmp can't be used (it is not a saved state); it is kept as /app/data/b.json")).toBe(
      'neonfx-state.good.json is onbruikbaar (het bestand is leeg) en blijft bewaard als /app/data/a.json. neonfx-state.json.tmp is onbruikbaar (het is geen bewaarde status) en blijft bewaard als /app/data/b.json',
    );
    const unclear = (kept: string) =>
      `It is not clear which saved account is the right one, so nothing is traded or saved. neonfx-state.json: saved 2026-12-01T10:00:00.000Z, balance 9924.01, 9 closed trades, 1 open positions, 0 waiting orders, next number 1019; neonfx-state.good.json can't be read (EACCES: permission denied, open '/app/data/neonfx-state.good.json'); neonfx-state.json.tmp can't be used (the file is empty)${kept}. Stop the bot, move each file that should not be used to another folder, and start it again`;
    const nl = (kept: string) =>
      `Het is niet duidelijk welke bewaarde rekening de juiste is, dus er wordt niet gehandeld en niets opgeslagen. neonfx-state.json: opgeslagen 2026-12-01T10:00:00.000Z, saldo 9924.01, 9 gesloten trades, 1 open posities, 0 wachtende orders, volgend nummer 1019; neonfx-state.good.json is niet te lezen (EACCES: permission denied, open '/app/data/neonfx-state.good.json'); neonfx-state.json.tmp is onbruikbaar (het bestand is leeg)${kept}. Stop de bot, verplaats elk bestand dat niet gebruikt moet worden naar een andere map en start hem opnieuw`;
    expect(tr(`NEONFX · ${unclear('. Kept as a.json, b.json')}`)).toBe(`NEONFX · ${nl('. Bewaard als a.json, b.json')}`);
    expect(tr(`The state is not saved: ${unclear('')}`)).toBe(`De status wordt niet opgeslagen: ${nl('')}`);
    const figures = 'balance 9924.01, 9 closed trades, 1 open positions, 0 waiting orders, next number 1019';
    expect(
      tr(
        `Could not save state: neonfx-state.json was changed by something else while the bot was running, so nothing is traded or saved. neonfx-state.json: saved 2026-12-01T10:00:00.000Z, ${figures}, 8 strategies, 12 earlier ones, 2 lessons, 1 benched for good, 24 rules on the leaderboard, 5000 tested; neonfx-state.good.json can't be used (it was changed after the bot saved it), but the account in it is valid: ${figures}. Not the same in each: account, autopilot, equity, lab. Kept as a.json, b.json. Stop the bot, move each file that should not be used to another folder, and start it again`,
      ),
    ).toBe(
      'Status opslaan mislukt: neonfx-state.json is door iets anders toegevoegd of gewijzigd terwijl de bot draaide, dus er wordt niet gehandeld en niets opgeslagen. neonfx-state.json: opgeslagen 2026-12-01T10:00:00.000Z, saldo 9924.01, 9 gesloten trades, 1 open posities, 0 wachtende orders, volgend nummer 1019, 8 strategieën, 12 eerdere, 2 lessen, 1 voorgoed op de bank, 24 regels op de ranglijst, 5000 getest; neonfx-state.good.json is onbruikbaar (het is gewijzigd nadat de bot het had opgeslagen), maar de rekening erin klopt wel: saldo 9924.01, 9 gesloten trades, 1 open posities, 0 wachtende orders, volgend nummer 1019. Niet overal gelijk: rekening, autopilot, vermogensverloop, lab. Bewaard als a.json, b.json. Stop de bot, verplaats elk bestand dat niet gebruikt moet worden naar een andere map en start hem opnieuw',
    );
    expect(
      tr('NEONFX bot stopped (SIGTERM). Nothing was saved: the bot was waiting for its owner. neonfx-state.json was changed by something else while the bot was running, so nothing is traded or saved. What this bot had not saved yet could not be kept either: ENOSPC: no space left'),
    ).toBe(
      'NEONFX-bot gestopt (SIGTERM). Er is niets opgeslagen: de bot wachtte op zijn eigenaar. neonfx-state.json is door iets anders toegevoegd of gewijzigd terwijl de bot draaide, dus er wordt niet gehandeld en niets opgeslagen. Ook wat deze bot nog niet had opgeslagen, kon niet worden bewaard: ENOSPC: no space left',
    );
    for (const part of ['leaderboard', 'equity history', 'daily report']) expect(tr(`not saved, because it could not be loaded again: the ${part} in it is not valid`)).toMatch(/^niet opgeslagen, want .+: (de|het) \S+ erin klopt niet$/);
    for (const why of ['it was not saved by this version of the bot', 'the links to the practice trades in it are not valid']) expect(tr(why)).not.toMatch(/\b(it|the|was|valid)\b/);
    expect(tr('NEONFX · NEONFX_OANDA_TRADE is ignored: NEONFX never sends an order, a close or another stop to a broker')).toBe(
      'NEONFX · NEONFX_OANDA_TRADE wordt genegeerd: NEONFX stuurt nooit een order, sluiting of andere stop naar een broker',
    );
    for (const [trades, it, n] of [['practice trade that was', 'it', '1 oefentrade die'], ['practice trades that were', 'them', '3 oefentrades die']]) {
      expect(tr(`${n[0]} ${trades} copied before may still be open at OANDA. NEONFX does not touch ${it}: check ${it} there by hand`)).toMatch(new RegExp(`^${n} eerder .+ misschien nog open bij OANDA\\. NEONFX doet daar niets mee: controleer .+ zelf$`));
    }
    expect(tr("NEONFX · The good copy can't be renewed: EISDIR: illegal operation")).toBe('NEONFX · De goede kopie kan niet worden vernieuwd: EISDIR: illegal operation');
    expect(tr("The saved state is missing. The good copy can't be renewed: EACCES")).toBe('De bewaarde status ontbreekt. De goede kopie kan niet worden vernieuwd: EACCES');
    for (const [what, nl] of [
      ['neonfx-state.good.json.0123456789abcdef.tmp was changed by something else while the bot was running', 'neonfx-state.good.json.0123456789abcdef.tmp is door iets anders toegevoegd of gewijzigd terwijl de bot draaide'],
      ['neonfx-state.json does not hold what was written to it', 'in neonfx-state.json staat niet wat is weggeschreven'],
      ["neonfx-state.json.tmp can't be read any more", 'neonfx-state.json.tmp is niet meer te lezen'],
    ]) {
      expect(tr(`${what}, so nothing is traded or saved. neonfx-state.json.0123456789abcdef.tmp: saved 2026-12-01T10:00:00.000Z, ${figures}. Kept as a.json. Stop the bot, move each file that should not be used to another folder, and start it again`)).toMatch(
        new RegExp(`^${nl}, dus er wordt niet gehandeld en niets opgeslagen\\. neonfx-state\\.json\\.0123456789abcdef\\.tmp: opgeslagen 2026-12-01T10:00:00\\.000Z, saldo 9924\\.01, .+ Bewaard als a\\.json\\. Stop de bot, verplaats`),
      );
      expect(tr(`${what}, so nothing is traded or saved. What this bot had not saved yet could not be kept either: ENOSPC`)).toBe(`${nl}, dus er wordt niet gehandeld en niets opgeslagen. Ook wat deze bot nog niet had opgeslagen, kon niet worden bewaard: ENOSPC`);
    }
    expect(tr(ON_HOLD)).toBe('De bot staat op pauze: het is niet duidelijk welke bewaarde rekening de juiste is, dus hij wacht op zijn eigenaar');
    expect(tr('NEONFX bot stopped (SIGTERM). Nothing was saved: the bot was waiting for its owner.')).toBe('NEONFX-bot gestopt (SIGTERM). Er is niets opgeslagen: de bot wachtte op zijn eigenaar.');
    expect(tr('NEONFX bot stopped (SIGTERM). Equity $9,924.01. State NOT saved: the file is empty')).toBe('NEONFX-bot gestopt (SIGTERM). Equity $9,924.01. Toestand NIET opgeslagen: het bestand is leeg');
    expect(tr('Could not save state: not saved, because it could not be loaded again: the strategies in it are not valid')).toBe(
      'Status opslaan mislukt: niet opgeslagen, want dit is niet opnieuw te laden: de strategieën erin kloppen niet',
    );
    expect(tr(NO_BROKER)).toBe('De bot staat op pauze: er is geen broker ingesteld. Stel er een in, of sta nagemaakte koersen toe met NEONFX_SIMULATOR=on');
    expect(tr(`NEONFX · ${NO_BROKER}. Until then nothing opens or closes, and open positions wait`)).toBe(
      'NEONFX · De bot staat op pauze: er is geen broker ingesteld. Stel er een in, of sta nagemaakte koersen toe met NEONFX_SIMULATOR=on. Tot dan opent en sluit er niets en wachten open posities',
    );
    for (const s of ['PAUSED · no broker is set up', 'The simulator is on (NEONFX_SIMULATOR): this paper account now trades on made-up prices', 'the file does not hold what was written to it']) {
      expect(tr(s)).not.toMatch(/\b(no|the|on|prices|paper|file|was|hold)\b/i);
    }
  });

  it('says in plain Dutch that another bot took the folder over, or that the folder can not be read', () => {
    setLang('nl');
    expect(tr(TAKEN_OVER)).toBe('De bot staat op pauze: een andere NEONFX-bot heeft deze datamap overgenomen, dus deze doet niets meer: stop hem');
    expect(tr(IN_DOUBT)).toBe('Handelen wacht: deze bot kan nu niet nagaan of de datamap nog van hem is');
    expect(tr("This bot can't check that it still owns the data folder, so nothing is saved now: EIO: i/o error")).toBe(
      'Deze bot kan niet nagaan of de datamap nog van hem is, dus er wordt nu niets opgeslagen: EIO: i/o error',
    );
    expect(tr("The state is written, but this bot can't check that it still owns the data folder, so it does not count as saved: EIO: i/o error")).toBe(
      'De status is weggeschreven, maar deze bot kan niet nagaan of de datamap nog van hem is, dus dit telt niet als opgeslagen: EIO: i/o error',
    );
    expect(tr("The data folder can't be read any more, so nothing is traded or saved. What this bot had not saved yet is kept, but not everything else could be looked at and kept: EACCES: permission denied, scandir 'data'")).toBe(
      "De datamap is niet meer te lezen, dus er wordt niet gehandeld en niets opgeslagen. Wat deze bot nog niet had opgeslagen, is bewaard, maar niet alles daarnaast kon worden bekeken en bewaard: EACCES: permission denied, scandir 'data'",
    );
    expect(
      tr("The data folder can't be read any more, so nothing is traded or saved. neonfx-state.json: saved 2026-12-01T10:00:00.000Z. Kept as neonfx-state.original-0123456789ab.json. Stop the bot, move each file that should not be used to another folder, and start it again"),
    ).toBe(
      'De datamap is niet meer te lezen, dus er wordt niet gehandeld en niets opgeslagen. neonfx-state.json: opgeslagen 2026-12-01T10:00:00.000Z. Bewaard als neonfx-state.original-0123456789ab.json. Stop de bot, verplaats elk bestand dat niet gebruikt moet worden naar een andere map en start hem opnieuw',
    );
  });

  it("translates each part of a strategy's last seven days (24/7 Bot tab)", () => {
    setLang('nl');
    // The text nodes of the dim block below the last judged signal, one span each.
    expect(tr('Last 7 days:')).toBe('Laatste 7 dagen:');
    expect(tr('no closed trades')).toBe('geen gesloten trades');
    expect(tr('unknown')).toBe('onbekend');
    expect(tr('incomplete')).toBe('onvolledig');
    expect(tr('67% wins')).toBe('67% winst');
    expect(tr('0% wins')).toBe('0% winst');
    expect(tr('100% wins')).toBe('100% winst');
    expect(tr('1 trade')).toBe('1 trade');
    expect(tr('3 trades')).toBe('3 trades');
    expect(tr('+$12.40')).toBe('+$12.40');
    // Anchored: only the whole part is translated.
    expect(tr('67% wins today')).toBe('67% wins today');
    expect(tr('about 67% wins')).toBe('about 67% wins');
    setLang('en');
    expect(tr('Last 7 days:')).toBe('Last 7 days:');
    expect(tr('67% wins')).toBe('67% wins');
  });

  it("translates each part of the paper account's last seven days (24/7 Bot tab)", () => {
    setLang('nl');
    // The text nodes of #bot-week, one span each.
    expect(tr('Last 7 days, paper account:')).toBe('Laatste 7 dagen, papieren rekening:');
    expect(tr('Closed automatically:')).toBe('Automatisch gesloten:');
    expect(tr('Closed by hand:')).toBe('Handmatig gesloten:');
    expect(tr('Total:')).toBe('Totaal:');
    expect(tr('History incomplete: trades of these seven days may be missing')).toBe('Historie onvolledig: er kunnen trades van deze zeven dagen ontbreken');
    expect(tr('unknown')).toBe('onbekend');
    expect(tr('no closed trades')).toBe('geen gesloten trades');
    expect(tr('1 trade')).toBe('1 trade');
    expect(tr('10 trades')).toBe('10 trades');
    expect(tr('0 trades')).toBe('0 trades');
    expect(tr('+$37.17')).toBe('+$37.17');
    expect(tr('-$12.40')).toBe('-$12.40');
    expect(tr('$0.00')).toBe('$0.00');
    setLang('en');
    expect(tr('Last 7 days, paper account:')).toBe('Last 7 days, paper account:');
    expect(tr('Total:')).toBe('Total:');
  });

  it("translates each part of a strategy's last judged signal (24/7 Bot tab)", () => {
    setLang('nl');
    // The text nodes of the dim block below a strategy's note, one span each.
    expect(tr('Last signal:')).toBe('Laatste signaal:');
    expect(tr('unknown')).toBe('onbekend');
    expect(tr('No signal judged since the bot started')).toBe('Nog geen signaal beoordeeld sinds de bot startte');
    expect(tr('Trade opened')).toBe('Trade geopend');
    expect(tr('No trade')).toBe('Geen trade');
    expect(tr('Order rejected')).toBe('Order geweigerd');
    expect(tr('BUY')).toBe('KOOP');
    expect(tr('SELL')).toBe('VERKOOP');
    expect(tr('BUY signal; no check stopped it')).toBe('KOOP-signaal; geen controle hield het tegen');
    expect(tr('SELL signal; no check stopped it')).toBe('VERKOOP-signaal; geen controle hield het tegen');
    expect(tr('BUY signal; no check stopped it, really')).toBe('BUY signal; no check stopped it, really');
    // Skip and engine reasons, as the autopilot logs them after "AUTOPILOT skipped ...: " or "order rejected (...): ".
    expect(tr('max 0 autopilot positions open')).toBe('max 0 autopilot-posities open');
    expect(tr('already in a trade on this pair')).toBe('zit al in een trade op dit paar');
    expect(tr('the moment to enter was 30 minutes ago')).toBe('het instapmoment was 30 minuten geleden');
    expect(tr('lesson "Avoid entries in the Asia session"')).toBe('les "Vermijd instappen in de Azië-sessie"');
    expect(tr('0.25% risk is below 0.01 lots with a 12.5-pip stop')).toBe('0.25% risico is minder dan 0,01 lot met een stop van 12.5 pips');
    expect(tr('0.25% risk is less than 0.01 lots with a 12.5-pip stop')).toBe('0.25% risico is minder dan 0,01 lot met een stop van 12.5 pips');
    expect(tr('AUTOPILOT skipped EURUSD: 0.25% risk is below 0.01 lots with a 12.5-pip stop')).toBe('AUTOPILOT slaat over: EURUSD: 0.25% risico is minder dan 0,01 lot met een stop van 12.5 pips');
    // The order ticket's warning and the REJECTED log of the same error keep their translation as on main.
    expect(tr('✕ 0.25% risk is less than 0.01 lots with a 12.5-pip stop')).toBe('✕ 0.25% risico is minder dan 0,01 lot met een stop van 12.5 pips');
    expect(tr('REJECTED: 0.25% risk is less than 0.01 lots with a 12.5-pip stop')).toBe('REJECTED: 0.25% risico is minder dan 0,01 lot met een stop van 12.5 pips');
    // A pair or reason from the bot that names an inherited property stays literal text.
    for (const s of ['valueOf', 'toString', 'constructor', '__proto__', 'hasOwnProperty']) expect(tr(s)).toBe(s);
    expect(hasTranslation('valueOf')).toBe(false);
    expect(tr('The FX market is closed for the weekend. It reopens Sunday 17:00 New York time')).toBe('De forexmarkt is dicht voor het weekend. Hij gaat zondag 17:00 New Yorkse tijd weer open');
    expect(tr('Risk guard: max 10 open positions/orders')).toBe('Risk guard: max 10 open posities/orders');
    setLang('en');
    expect(tr('unknown')).toBe('unknown');
    expect(tr('BUY signal; no check stopped it')).toBe('BUY signal; no check stopped it');
  });

  it('translates the signal log of the 24/7 Bot tab', () => {
    setLang('nl');
    const nl: [string, string][] = [
      ['Signal log', 'Signaallogboek'],
      ['Signal log:', 'Signaallogboek:'],
      ['no signals recorded yet', 'nog geen signalen vastgelegd'],
      ['Signals recorded since', 'Signalen vastgelegd sinds'],
      ['Signal log incomplete: earlier signals are missing', 'Signaallogboek onvolledig: eerdere signalen ontbreken'],
      ['Signals', 'Signalen'],
      ['Why no trade', 'Waarom geen trade'],
      ['All strategies', 'Alle strategieën'],
      ['replaced', 'vervangen'],
      ['currency exposure limit', 'grens per valuta'],
      ['maximum of open positions', 'maximum aantal open posities'],
      ['too late to enter', 'te laat om in te stappen'],
      ['lesson', 'les'],
      ['lesson, as a precaution', 'les, uit voorzorg'],
      ['position too small', 'positie te klein'],
      ['other reason', 'andere reden'],
      // reused
      ['Strategy', 'Strategie'],
      ['Trade opened', 'Trade geopend'],
      ['No trade', 'Geen trade'],
      ['Order rejected', 'Order geweigerd'],
      ['unknown', 'onbekend'],
      ['already in a trade on this pair', 'zit al in een trade op dit paar'],
      ['another strategy holds the opposite side', 'een andere strategie zit aan de andere kant'],
    ];
    for (const [en, t] of nl) {
      expect(hasTranslation(en)).toBe(true);
      expect(tr(en)).toBe(t);
    }
    for (const n of [0, 1, 7, 12, 30, 1234]) expect(tr(`Other replaced strategies (${n})`)).toBe(`Andere vervangen strategieën (${n})`);
    for (const s of ['Other replaced strategies (x)', 'Other replaced strategies ()', 'Other replaced strategies (3) more', 'Other replaced strategies (-3)']) expect(tr(s)).toBe(s);
    setLang('en');
    expect(tr('Other replaced strategies (3)')).toBe('Other replaced strategies (3)');
    expect(tr('Signal log')).toBe('Signal log');
  });

  it('translates multi-line bot messages, keeping indentation', () => {
    setLang('nl');
    expect(trLines('NEONFX daily report (paper trading)\nStrategies:\n  none deployed')).toBe('NEONFX dagrapport (papierhandel)\nStrategieën:\n  geen ingezet');
    expect(tr('NEONFX · deployed Donchian 20 breakout · SL 2×ATR · no TP on probation (0.25% risk)')).toBe(
      'NEONFX · AUTOPILOT zet in: Donchian 20-uitbraak · SL 2×ATR · geen TP op proef (0.25% risico)',
    );
  });

  it('localises month names and detects the browser language', () => {
    setLang('nl');
    expect(dateTime(new Date(2026, 9, 5, 14, 5).getTime())).toBe('5 okt 14:05');
    setLang('en');
    expect(dateTime(new Date(2026, 9, 5, 14, 5).getTime())).toBe('5 Oct 14:05');
    expect(detectLang('nl-NL')).toBe('nl');
    expect(detectLang('nl')).toBe('nl');
    expect(detectLang('en-US')).toBe('en');
    expect(detectLang(undefined)).toBe('en');
  });
});
