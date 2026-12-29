/** How long a copied secret stays on the clipboard. */
const CLIPBOARD_CLEAR_MS = 30_000;

let clearTimer: number | null = null;

/**
 * Clears the clipboard half a minute after a copy, if it still holds what was
 * copied. Best effort, and said to be: a browser lets a page write the
 * clipboard only while it has focus, and reading it back to compare needs a
 * permission most people never grant — so when the check cannot be made, the
 * clipboard is cleared only if this tab is focused at the time.
 */
export function scheduleClipboardClear(copied: string): void {
  if (clearTimer !== null) window.clearTimeout(clearTimer);
  clearTimer = window.setTimeout(() => {
    clearTimer = null;
    if (!document.hasFocus()) return;
    void navigator.clipboard
      .readText()
      .then((now) => (now === copied ? navigator.clipboard.writeText('') : undefined))
      .catch(() => navigator.clipboard.writeText('').catch(() => undefined));
  }, CLIPBOARD_CLEAR_MS);
}
