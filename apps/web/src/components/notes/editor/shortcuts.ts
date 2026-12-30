/**
 * Every keyboard shortcut the notes editor answers, in one place: what the
 * toolbar's tooltips show and what the user guide lists. `Mod` is Ctrl, or ⌘
 * on a Mac; `Alt` is ⌥ there. Most are Tiptap's own defaults — the same keys
 * Notion and Google Docs people already know — and the rest are bound in
 * `extensions.ts` (link), `secret-mark.ts` (hidden text) and the page (save).
 */
export const SHORTCUTS = {
  undo: ['Mod', 'Z'],
  redo: ['Mod', 'Shift', 'Z'],
  text: ['Mod', 'Alt', '0'],
  h1: ['Mod', 'Alt', '1'],
  h2: ['Mod', 'Alt', '2'],
  h3: ['Mod', 'Alt', '3'],
  bold: ['Mod', 'B'],
  italic: ['Mod', 'I'],
  underline: ['Mod', 'U'],
  strike: ['Mod', 'Shift', 'S'],
  highlight: ['Mod', 'Shift', 'H'],
  code: ['Mod', 'E'],
  secret: ['Mod', 'Shift', 'L'],
  link: ['Mod', 'K'],
  bullets: ['Mod', 'Shift', '8'],
  numbers: ['Mod', 'Shift', '7'],
  todo: ['Mod', 'Shift', '9'],
  quote: ['Mod', 'Shift', 'B'],
  codeBlock: ['Mod', 'Alt', 'C'],
  save: ['Mod', 'S'],
} as const satisfies Record<string, readonly string[]>;

export type ShortcutName = keyof typeof SHORTCUTS;

/** A chord's keys as this platform prints them on its key caps. */
export function platformKeys(keys: readonly string[], mod: string): string[] {
  const mac = mod === '⌘';
  return keys.map((key) => (key === 'Mod' ? mod : key === 'Alt' ? (mac ? '⌥' : 'Alt') : key));
}
