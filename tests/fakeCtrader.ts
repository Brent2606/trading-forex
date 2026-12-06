import { PT, type WsLike } from '../bot/ctrader';
import { INSTRUMENTS } from '../src/core/instruments';

const MIN = 60_000;
const H = 3_600_000;

/** In-memory fake of the cTrader Open API JSON endpoint (only what NEONFX uses). */
export class FakeCtrader {
  sockets: FakeWs[] = [];
  received: { payloadType: number; payload: Record<string, unknown> }[] = [];
  accounts: Record<string, unknown>[] = [{ ctidTraderAccountId: 777, isLive: false, traderLogin: 5550001, brokerTitleShort: 'DemoBroker' }];
  validAccess = 'access-1';
  /** The account the authorisation answers for, when it is not the one that was asked for. */
  authAs: number | null = null;
  refreshCount = 0;
  failAppAuth = false;
  symbolNames = INSTRUMENTS.map((i) => `${i.symbol}.r`);

  factory = (url: string): WsLike => {
    const ws = new FakeWs(this, url);
    this.sockets.push(ws);
    queueMicrotask(() => ws.onopen?.());
    return ws;
  };

  get last(): FakeWs {
    return this.sockets[this.sockets.length - 1];
  }

  answer(ws: FakeWs, raw: string): void {
    const msg = JSON.parse(raw) as { clientMsgId?: string; payloadType: number; payload: Record<string, unknown> };
    this.received.push({ payloadType: msg.payloadType, payload: msg.payload });
    const reply = (payloadType: number, payload: Record<string, unknown>) =>
      queueMicrotask(() => ws.onmessage?.({ data: JSON.stringify({ clientMsgId: msg.clientMsgId, payloadType, payload }) }));
    const err = (code: string) => reply(PT.OA_ERROR_RES, { errorCode: code, description: code.toLowerCase() });
    const p = msg.payload;
    switch (msg.payloadType) {
      case PT.HEARTBEAT:
        return;
      case PT.APP_AUTH_REQ:
        return this.failAppAuth || p.clientSecret !== 'secret' ? err('CH_CLIENT_AUTH_FAILURE') : reply(PT.APP_AUTH_RES, {});
      case PT.ACCOUNT_LIST_REQ:
        return p.accessToken !== this.validAccess
          ? err('CH_ACCESS_TOKEN_INVALID')
          : reply(PT.ACCOUNT_LIST_RES, { accessToken: p.accessToken, permissionScope: 1, ctidTraderAccount: this.accounts });
      case PT.REFRESH_TOKEN_REQ:
        if (p.refreshToken !== `refresh-${this.refreshCount + 1}`) return err('CH_ACCESS_TOKEN_INVALID');
        this.refreshCount++;
        this.validAccess = `access-${this.refreshCount + 1}`;
        return reply(PT.REFRESH_TOKEN_RES, { accessToken: this.validAccess, tokenType: 'bearer', expiresIn: 2628000, refreshToken: `refresh-${this.refreshCount + 1}` });
      case PT.ACCOUNT_AUTH_REQ:
        return p.accessToken !== this.validAccess ? err('CH_ACCESS_TOKEN_INVALID') : reply(PT.ACCOUNT_AUTH_RES, { ctidTraderAccountId: this.authAs ?? p.ctidTraderAccountId });
      case PT.SYMBOLS_LIST_REQ:
        return reply(PT.SYMBOLS_LIST_RES, {
          symbol: [
            ...this.symbolNames.map((n, i) => ({ symbolId: 100 + i, symbolName: n, enabled: true })),
            { symbolId: 999, symbolName: 'XAUUSD', enabled: true },
          ],
        });
      case PT.SYMBOL_BY_ID_REQ:
        return reply(PT.SYMBOL_BY_ID_RES, {
          symbol: (p.symbolId as number[]).map((id) => ({ symbolId: id, digits: this.symbolNames[id - 100]?.includes('JPY') ? 3 : 5 })),
        });
      case PT.TRENDBARS_REQ: {
        const from = p.fromTimestamp as number;
        const to = p.toTimestamp as number;
        const step = p.period === 9 ? H : MIN;
        const jpy = this.symbolNames[(p.symbolId as number) - 100]?.includes('JPY');
        const base = jpy ? 15_000_000 : 110_000;
        const bars = [];
        for (let t = Math.ceil(from / step) * step; t < to; t += step) {
          bars.push({ low: base, deltaOpen: 10, deltaHigh: 30, deltaClose: 20, utcTimestampInMinutes: t / MIN, volume: 5, period: p.period });
        }
        return reply(PT.TRENDBARS_RES, { ctidTraderAccountId: 777, period: p.period, trendbar: bars, symbolId: p.symbolId });
      }
      case PT.SUBSCRIBE_SPOTS_REQ:
        return reply(PT.SUBSCRIBE_SPOTS_RES, { ctidTraderAccountId: 777 });
      default:
        return err('UNKNOWN');
    }
  }

  /** Pushes an unsolicited event to the latest socket. */
  push(payloadType: number, payload: Record<string, unknown>): void {
    this.last.onmessage?.({ data: JSON.stringify({ payloadType, payload }) });
  }
}

export class FakeWs implements WsLike {
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev?: unknown) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  closed = false;
  constructor(
    private readonly server: FakeCtrader,
    readonly url: string,
  ) {}
  send(data: string): void {
    if (!this.closed) this.server.answer(this, data);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.onclose?.());
  }
}
