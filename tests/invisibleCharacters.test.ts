import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { redactText } from '../bot/redact';

/**
 * H-01: the source holds no character that can't be seen. A non-breaking space, a thin space, a
 * line or paragraph separator (U+2028, U+2029), a zero-width space or a byte order mark looks like
 * a plain space or like nothing at all: a reader can't check what a pattern or a test holds, and an
 * editor may take such a character out or change it without a word. Where one is needed, the
 * source names it with an escape (as `\u2028`): that means the same, and it can be read.
 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** The folders with the source of the bot and the terminal, the tests and the scripts. */
const FOLDERS = ['bot', 'src', 'tests', 'scripts', 'research'];
const CODE = /\.(?:ts|tsx|js|mjs|cjs)$/;
/**
 * Known, and left as it is: the byte order mark that parseCsv takes off the start of a file stands
 * in its pattern as the character itself. Outside what this check was made for (H-01 is about the
 * masking of secrets); written as an escape it would read better.
 */
const KNOWN: Record<string, string[]> = { 'src/core/csv.ts': ['167:32 U+FEFF'] };

/** Blank space other than a plain space, a line or paragraph separator, a format character (zero width, a byte order mark), or a control character other than a tab, a line feed or a carriage return. */
const INVISIBLE = /(?![ \t\n\r])[\p{Zs}\p{Zl}\p{Zp}\p{Cf}\p{Cc}]/gu;

/** Each invisible character in a text: where it is (line:column) and which one (U+XXXX). */
function invisible(text: string): string[] {
  const found: string[] = [];
  text.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(INVISIBLE)) found.push(`${i + 1}:${m.index + 1} U+${m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`);
  });
  return found;
}

/** Every file with code in a folder, also in the folders under it. */
function codeIn(folder: string): string[] {
  const all: string[] = [];
  for (const name of readdirSync(folder)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(folder, name);
    if (statSync(p).isDirectory()) all.push(...codeIn(p));
    else if (CODE.test(name)) all.push(p);
  }
  return all;
}

describe('H-01: no invisible characters in the source', () => {
  const files = FOLDERS.flatMap((f) => codeIn(join(ROOT, f))).map((p) => relative(ROOT, p).split('\\').join('/'));

  it('the check finds each kind, and nothing that can be seen', () => {
    const kinds = ['\u00a0', '\u2007', '\u2009', '\u202f', '\u3000', '\u1680', '\u2028', '\u2029', '\u200b', '\u200d', '\u2060', '\ufeff', '\u0085', '\v', '\f', '\0'];
    for (const c of kinds) expect([c.codePointAt(0), invisible(`ab${c}c`)]).toEqual([c.codePointAt(0), [`1:3 U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`]]);
    expect(invisible('line one\nx = "\u2028"')).toEqual(['2:6 U+2028']);
    // Letters with accents, dashes, a middle dot, quotes and other scripts can be seen: allowed.
    expect(invisible('één, über, — … · → ‘’ “” € ✓ 日本語\ta plain space, a tab\r\n')).toEqual([]);
  });

  it('the files of the masking are among those looked at', () => {
    for (const f of ['bot/redact.ts', 'bot/thrown.ts', 'bot/main.ts', 'tests/thrown.test.ts', 'tests/botStart.test.ts', 'tests/invisibleCharacters.test.ts', 'src/core/csv.ts']) expect(files).toContain(f);
  });

  it('no file holds one, but the one that is known', () => {
    for (const f of files) expect([f, invisible(readFileSync(join(ROOT, f), 'utf8'))]).toEqual([f, KNOWN[f] ?? []]);
  });

  it('the patterns of the masking still know U+2028 and U+2029 as the end of a line, and a non-breaking space as blank space', () => {
    // A value on the line after the separator is masked up to the next \n; on the same line after = it would be one word.
    expect(redactText('token=\u2028abc def\nnext line')).toBe('token=\u2028[redacted]\nnext line');
    expect(redactText('token=\u2029abc def\nnext line')).toBe('token=\u2029[redacted]\nnext line');
    expect(redactText('token=\u00a0abc def\nnext line')).toBe('token=\u00a0[redacted] def\nnext line');
    expect(redactText('token\u2028: abc def')).toBe('token\u2028: [redacted]');
  });
});
