---
title: Secret Notes
description: An encrypted notebook for backup codes, two-step sign-in keys, bank details and recovery phrases. Pages, pictures and files are encrypted on your device.
keywords: [secret notes, encrypted notes, backup codes, 2fa backup codes, recovery phrase, secure notes, one-time link]
updated: 2026-12-30
---

Secret Notes is a notebook for the things you must keep but must not lose:
the backup codes a website gives you when you turn on two-step sign-in, the
setup key behind your authenticator app, bank and card details, a crypto
wallet's recovery phrase, Wi-Fi passwords, ID numbers. It works like a simple
Notion: pages, headings, lists, checklists, tables, pictures and files.

Every page is **encrypted on your device** before it is saved. Its title too:
xecret does not know what your pages are called.

## Two notebooks

- **My notes** is yours alone, the same whichever organisation you have open,
  and it stays yours if you leave an organisation. Open it from **My notes** in
  the sidebar (or press `Y`).
- **Shared notes** belong to an organisation, for things a team keeps
  together, like a root account's backup codes or a shared login. Each page is
  encrypted to the members it is shared with, and nobody else can read it.
  Open it from **Shared notes** in the sidebar (or press `N`).

## Recoverable or fully private

The first time you open My notes, you choose what happens if you ever forget
everything. You can change your mind at any time in **Settings**.

| | Recoverable | Fully private |
|---|---|---|
| Encrypted on your device | Yes | Yes |
| You forget your passphrase but have a recovery code | Your notes open | Your notes open |
| You lose your passphrase **and** every recovery code | Reset your vault, then **Recover my notes** | Gone for good, unless you bring back your old vault within seven days |
| Who else holds a key | xecret keeps a locked copy of your notebook's key | Nobody, not even xecret |

**Recoverable** suits most people. To make recovery possible, xecret keeps a
copy of the key to your notebook, locked under the service's own key. That
means xecret could open a recoverable notebook, and so could somebody who took
over your xecret account and reset its vault.

**Fully private** suits people who already keep their recovery codes safe.
Switching to it deletes xecret's copy straight away, then re-encrypts every page
with a new key on your device. Keep the tab open while it runs; if it is
interrupted, it carries on the next time you open your notes. Page history is
cleared, because it was kept under the old keys.

An organisation's owner or admin makes the same choice for its shared notes.

## Writing

There are three ways to format, and they all do the same thing:

- **The toolbar** above every page: headings, bold, italic, underline, lists,
  checklists, pictures and files, with quotes, code, tables and dividers under
  **⋯ More tools**. Hover over a button to see its name and its shortcut.
- **Select some text** for a menu over it.
- **Shortcuts**, as in Notion: type `/` for any block, `# ` for a heading,
  `- ` for a list, `[] ` for a checklist, or press a key combination:

| Press (Ctrl on Windows, ⌘ on a Mac) | To |
| --- | --- |
| Ctrl + B, I, U | Bold, italic, underline |
| Ctrl + Shift + S | Strikethrough |
| Ctrl + Shift + H | Highlight |
| Ctrl + E | Inline code |
| Ctrl + K | Add or change a link |
| Ctrl + Shift + L | Hide or show the selected text |
| Ctrl + Alt + 1, 2, 3 | Heading 1, 2, 3 (Ctrl + Alt + 0 for normal text) |
| Ctrl + Shift + 8, 7, 9 | Bulleted list, numbered list, checklist |
| Ctrl + Shift + B | Quote |
| Ctrl + Alt + C | Code block |
| Ctrl + Z, Ctrl + Shift + Z | Undo, redo |
| Ctrl + S | Save now |

Press **Enter** in a page's title to start writing in the page.

Pages save themselves a moment after you stop typing, and **Ctrl/⌘ + S** saves
at once. If a save can't reach xecret — the connection drops, you leave the
page, or your vault locks — what you wrote is kept on your device, encrypted,
and the page offers it back the next time you open it. The line above the page says when it was last saved. If the same page
was changed in another tab or on another device while you were writing, xecret
says so and offers **Compare and choose**: the two versions side by side, with
what differs marked. Keep yours or theirs whole — and before you do, copy
either one with **Copy all**, or save it as a page of its own with **Duplicate
as a new page**. It never quietly overwrites either one.

### Hidden text

Mark a backup code or a password as **hidden** with the lock button in the
toolbar, or Ctrl/⌘ + Shift + L. Hidden text is blurred until you hover over it
for a moment, click into it, or press **Show secrets** for the page. This protects it from someone
looking over your shoulder or a screen you are sharing. Select hidden text and
press **Copy** to copy it; xecret clears the clipboard about 30 seconds later
where your browser allows it.

### Templates

**New page → Start from a template** offers ready-made pages for backup codes,
a two-step setup key, an account login, a bank account, a credit card, Wi-Fi, a
wallet recovery phrase, ID documents, software licences and emergency
information. The parts
that should be secret are already marked hidden.

### Pictures and files

Drag a picture or a file onto the page, paste it, or use the picture or
paperclip button in the toolbar. A picture is shrunk and redrawn on your device before it is
encrypted, which also removes the location and camera details a phone photo
carries. Pictures can be up to 10 MB after shrinking; files and PDFs up to 25 MB.

## Organising

- **Folders** keep pages together. Make one with the folder button beside **New
  page**, or **New folder inside** from a folder's **⋯** menu — folders go five
  levels deep. A folder's **⋯** menu also renames it (or double-click its name),
  gives it a colour, moves it, or moves it and everything inside it to the
  Trash. Folder names are encrypted like page titles.
- Drag a page or a folder onto a folder to put it inside, onto a page to put it
  beside that page, or onto **Pages** for the top level. **Move to…** in the
  **⋯** menu does the same without dragging. Use **+** beside a folder to add a
  page to it.
- Drag the sidebar's right edge to make it wider; xecret remembers the width on
  this device. Folders don't count towards your plan's pages.
- In an organisation's shared notes, **Share with members** in a folder's
  **⋯** menu shares the folder. Pages made in it afterwards are shared with the
  same people; pages already in it keep their own sharing.
- **Storage** counts your pictures and files and the text of your pages,
  including pages in the Trash until they are deleted for good.
- **Pin** the pages you open most from the page's **⋯** menu.
- **Search** finds pages by title straight away. **Search inside pages too**
  looks through the words on each page. Search happens on your device: your
  pages are never searched on our servers.
- **Move to Trash** keeps a page for 30 days. Restore it from **Trash**, or
  delete it for good. Pages in the Trash don't count towards your plan.

## Keeping a page safer still

From a page's **⋯** menu:

- **Ask for my passphrase to open** puts your vault passphrase in front of that
  one page, even while your vault is unlocked.
- **Page history** shows earlier versions and restores any of them. Restoring
  keeps what the page said just before in the history too, so you can go back.
- **Print** prints the page with hidden text shown, for a paper copy of backup
  codes kept somewhere safe.
- **Download as Markdown** saves the page as a readable file.

**Settings → Blur notes when I switch away** blurs your notes whenever the
window is not in front, which is handy on a video call.

## Sending a page to someone

**⋯ → Send a one-time link** makes a link to a copy of the page. The person you
send it to needs no account. The link stops working once it has been opened
(or opened the number of times you chose), when it expires, or when you revoke
it.

The page is encrypted with a key that is only in the link itself, in the part
after the `#`, which browsers never send to a server. You can add a
**passcode**, which the recipient types to open the link; tell it to them some
other way, such as saying it out loud. A chat app that previews the link can't use
it up, because opening it needs the part after the `#`. Five wrong passcodes end
the link.

## Sharing with your team

On a shared page, **⋯ → Share with members** lists who can open it, each as
someone who **can view**, **can edit** or **can manage** (share and delete). When
you remove someone, or someone leaves the organisation, the page gets a new key
the next time an editor opens it, so they can't read anything written after that.

## Plans

| | Free | Pro | Team | Enterprise |
|---|---|---|---|---|
| Pages | 20 | 500 | 2,000 | Unlimited |
| Pictures and files | 50 MB | 2 GB | 10 GB | Unlimited |
| Page history | 5 versions | 100 | 250 | 1,000 |

My notes take the best plan of any organisation you own; shared notes count
against their organisation's plan. If you move to a smaller plan, nothing is
locked: you can still read, edit, export and delete every page. Only new pages
and new pictures wait until you are back under the limit.

## Taking your notes with you

**Settings → Export all pages** downloads a `.zip` of every page as Markdown,
with its pictures and files beside it. The file is **not encrypted**: anybody
who gets it can read it.

## Deleting all your notes

**Settings → Delete all my notes** deletes every page, picture and file for
good, with the key that opens them. Nobody can bring them back. To be sure it is
really you, xecret first asks you to sign in again and then enter a code it
emails to you — the same two checks as a vault reset. Nothing is deleted until
you enter the code.

## If your vault was reset

If you reset your vault because you lost your passphrase and every recovery
code:

- **Recoverable** notes show **Recover my notes**. One click, and they open with
  your new vault.
- **Fully private** notes can only be opened by the old vault. For seven days
  after the reset you can bring it back from **Account settings → Vault** with
  its passphrase or a recovery code, and your notes come back with it. After
  that, **start a new notebook** deletes the old pages, because nobody can open
  them. It asks you to sign in again and enter an emailed code first.
