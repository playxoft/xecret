/**
 * A JSON value, shown formatted without being changed.
 *
 * ── Whitespace only, never a round trip ──
 * `JSON.stringify(JSON.parse(value), null, 2)` is the obvious way to pretty
 * print, and it is wrong for a secrets manager: the round trip rewrites the
 * value as well as its layout. An integer past 2^53 comes back rounded
 * (`12345678901234567890` reads as `12345678901234567000`), `1.0` comes back
 * as `1`, `é` comes back as `é`, and a duplicated key loses one of its
 * values. Shown, that is a value the store does not hold; saved, it is a
 * different credential.
 *
 * So `JSON.parse` only answers whether the text is JSON, and the formatting is
 * done on the text itself: every string and every number, `true`, `false` and
 * `null` is copied through character for character, and only the whitespace
 * between them is decided here. Two values that differ only in layout format
 * the same, and a value formatted and then compacted is the compact value it
 * started as.
 *
 * ── An edit made in the formatted view ──
 * The formatted text is a view of the value, not a new value. Opened and left
 * alone, or changed only in its whitespace, it writes nothing, and a change
 * made in it to a value stored on one line is saved on one line. See
 * `jsonEditToDraft`.
 *
 * Pure, so every rule is tested directly.
 */

/** Two spaces, as every formatter a developer is likely to compare against uses. */
const INDENT = '  ';

/** The four characters JSON allows between tokens. */
function isJsonWhitespace(char: string): boolean {
  return char === ' ' || char === '\n' || char === '\r' || char === '\t';
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Re-lays out valid JSON: indented with `indent`, or compacted when `indent`
 * is `null`. `null` for text that is not JSON.
 */
function relayout(text: string, indent: string | null): string | null {
  if (!parses(text)) return null;

  let out = '';
  let depth = 0;
  const newline = () => (indent === null ? '' : `\n${indent.repeat(depth)}`);

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;

    if (char === '"') {
      // A string, copied exactly, escapes and all. The text parsed, so the
      // closing quote is there.
      let end = index + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      out += text.slice(index, end + 1);
      index = end;
      continue;
    }

    if (isJsonWhitespace(char)) continue;

    if (char === '{' || char === '[') {
      const close = char === '{' ? '}' : ']';
      // An empty object or array stays on one line: `{}`, not a brace on a
      // line of its own above another.
      let next = index + 1;
      while (next < text.length && isJsonWhitespace(text[next]!)) next += 1;
      if (text[next] === close) {
        out += char + close;
        index = next;
        continue;
      }
      depth += 1;
      out += char + newline();
      continue;
    }

    if (char === '}' || char === ']') {
      depth -= 1;
      out += newline() + char;
      continue;
    }

    if (char === ',') {
      out += `,${newline()}`;
      continue;
    }

    if (char === ':') {
      out += indent === null ? ':' : ': ';
      continue;
    }

    // A number, `true`, `false` or `null`, one character at a time.
    out += char;
  }

  return out;
}

/** The value indented two spaces a level, or `null` when it is not JSON. */
export function prettyJson(text: string): string | null {
  return relayout(text, INDENT);
}

/** The value with every insignificant space taken out, or `null` when it is not JSON. */
export function compactJson(text: string): string | null {
  return relayout(text, null);
}

/**
 * Whether a value is worth offering in the formatted view: an object or an
 * array. `42`, `"text"` and `true` are JSON too, and formatting them changes
 * nothing.
 */
export function looksLikeJson(text: string): boolean {
  const start = text.trimStart()[0];
  return (start === '{' || start === '[') && parses(text);
}

/**
 * What an edit in the formatted view means for the value that will be saved.
 *
 * `source` is the value as it was when the view was opened, and `text` is what
 * the view now holds.
 *
 *  - The view unchanged (or changed back) is the value unchanged: `source`
 *    itself, byte for byte, so nothing is dirty and nothing is written.
 *  - So is a change of whitespace alone, whatever layout the value was stored
 *    in: a line break typed in the view and taken out again, or one left in,
 *    changes no token, and the stored value is kept exactly as it was.
 *  - A real change to a value stored on one line is saved on one line,
 *    compacted, once it is valid JSON. The formatting was the view's, and a
 *    value that breaks across lines is one that `--env-file` and every dotenv
 *    reader cut off at the first line break.
 *  - Anything else is saved as typed: JSON half way through an edit, or a
 *    change to a value that was already stored across several lines.
 */
export function jsonEditToDraft(source: string, text: string): string {
  if (text === (prettyJson(source) ?? source)) return source;
  const sourceTokens = compactJson(source);
  const textTokens = compactJson(text);
  if (sourceTokens !== null && textTokens !== null) {
    if (textTokens === sourceTokens) return source;
    if (!/[\r\n]/.test(source)) return textTokens;
  }
  return text;
}

/**
 * How many lines a formatted view opens at, before anybody drags it: the whole
 * value up to this many, then it scrolls. The corner's handle takes it further.
 */
export const JSON_VIEW_LINES = 16;

/** Lines in `text`, at least one. */
export function lineCount(text: string): number {
  let lines = 1;
  for (const char of text) if (char === '\n') lines += 1;
  return lines;
}
