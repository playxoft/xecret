/** How long a copied secret stays on the clipboard. */
const CLIPBOARD_CLEAR_MS = 30_000;

let clearTimer: number | null = null;

/**
 * Clears the clipboard half a minute after a secret was copied from a page.
 * Best effort, and said to be: a browser lets a page write the clipboard only
 * while it has focus, so the clear happens when this tab is in front at the
 * time. It does not read the clipboard back to compare — that asks for a
 * permission out of nowhere in Chrome and is refused elsewhere — so something
 * copied since, in this tab, is cleared too; the next copy here restarts the
 * half minute.
 */
export function scheduleClipboardClear(): void {
  if (clearTimer !== null) window.clearTimeout(clearTimer);
  clearTimer = window.setTimeout(() => {
    clearTimer = null;
    if (!document.hasFocus()) return;
    void navigator.clipboard.writeText('').catch(() => undefined);
  }, CLIPBOARD_CLEAR_MS);
}
