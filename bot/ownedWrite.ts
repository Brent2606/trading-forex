/**
 * Something the bot writes into its data folder next to the state, such as the tokens of its
 * broker. Like the state, it belongs to the bot that owns the folder: it is only written while
 * `may` says that this bot provably owns it (see StateFile.mayWrite). While that is unknown it
 * waits in memory, and it is written at the next `flush` that gets a yes. A bot that lost the
 * folder never writes it: then it is only in its memory, and that is said.
 */
export class OwnedWrite<T> {
  private waiting: T | null = null;
  /** What was said last about it ('' = nothing is wrong), so each change is said once. */
  private said = '';

  constructor(
    /** What it is, to say so: "The new cTrader token pair". */
    private readonly what: string,
    private readonly write: (value: T) => void,
    private readonly may: () => 'yes' | 'no' | 'unknown',
    /** Why ownership can't be checked now. */
    private readonly doubt: () => string,
    private readonly log: (msg: string, kind: 'ok' | 'warn' | 'err') => void,
    /** What the owner can do when it was never written. */
    private readonly lost = '',
  ) {}

  /** A new value: it replaces one that still waits, and is written now when that may. */
  keep(value: T): void {
    this.waiting = value;
    this.flush();
  }

  /** Writes what waits, when that may now. */
  flush(): void {
    if (this.waiting === null) return;
    const may = this.may();
    let said = '';
    if (may === 'yes') {
      try {
        this.write(this.waiting);
        this.waiting = null;
        if (this.said) this.log(`${this.what} is saved`, 'ok');
      } catch (e) {
        said = `${this.what} could not be saved (${e instanceof Error ? e.message : String(e)}). It is tried again`;
      }
    } else if (may === 'unknown') said = `${this.what} is not saved yet: this bot can't check now that it still owns its data folder (${this.doubt()})`;
    else {
      said = `${this.what} is not saved: this bot may no longer use its data folder.${this.lost ? ` ${this.lost}` : ''}`;
      this.waiting = null;
    }
    if (said && said !== this.said) this.log(said, may === 'unknown' ? 'warn' : 'err');
    this.said = said;
  }

  /** Something still waits to be written. */
  get pending(): boolean {
    return this.waiting !== null;
  }
}
