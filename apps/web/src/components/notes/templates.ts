import type { NoteBody, NoteDoc, NoteTitle } from './types';

/**
 * Ready-made pages for the things people actually keep here — an even number of
 * them, so the two-column grid that offers them never ends on a lone card. A blank page asks
 * a person to know what to write; a template that says "Backup codes" with a
 * hidden line ready for each one does not. Every value a template expects to be
 * secret is already marked hidden, so the safe way is also the obvious one.
 *
 * Each hidden value starts as a placeholder word, hidden: typing over it keeps
 * what is typed hidden (see `secret-mark.ts`). A field with nothing to suggest
 * has no text node at all — an empty one is invalid, and a page that fails the
 * schema opens blank. `templates.test.ts` loads every template through the
 * editor's own schema.
 */

export interface NoteTemplate {
  id: string;
  title: NoteTitle;
  description: string;
  body: NoteBody;
}

const text = (value: string): NoteDoc => ({ type: 'text', text: value });
const hidden = (value: string): NoteDoc => ({
  type: 'text',
  text: value,
  marks: [{ type: 'secret' }],
});
const bold = (value: string): NoteDoc => ({ type: 'text', text: value, marks: [{ type: 'bold' }] });
const p = (...content: NoteDoc[]): NoteDoc => ({
  type: 'paragraph',
  content: content.filter((node) => node.type !== 'text' || (node.text ?? '') !== ''),
});
const h2 = (value: string): NoteDoc => ({
  type: 'heading',
  attrs: { level: 2 },
  content: [text(value)],
});
const field = (label: string, placeholder: string): NoteDoc =>
  p(bold(`${label}: `), hidden(placeholder));
const plainField = (label: string, placeholder: string): NoteDoc =>
  p(bold(`${label}: `), text(placeholder));
/** A checklist whose items are secrets: backup codes, crossed off as they are used. */
const hiddenTasks = (...items: string[]): NoteDoc => ({
  type: 'taskList',
  content: items.map((item) => ({
    type: 'taskItem',
    attrs: { checked: false },
    content: [p(hidden(item))],
  })),
});
const callout = (value: string): NoteDoc => ({ type: 'blockquote', content: [p(text(value))] });

const body = (...content: NoteDoc[]): NoteBody => ({ v: 1, doc: { type: 'doc', content } });

export const NOTE_TEMPLATES: readonly NoteTemplate[] = [
  {
    id: 'backup-codes',
    title: { title: 'Backup codes', icon: '🔑' },
    description: 'The one-time codes a website gives you when you turn on two-step sign-in.',
    // A getter: the date is the day the page is made, not the day the app loaded.
    get body() {
      return body(
        plainField('Website or app', 'e.g. Google, GitHub, your bank'),
        plainField('Account', 'the email or username'),
        plainField('Saved on', new Date().toLocaleDateString()),
        h2('Codes'),
        callout('Cross each code off once it has been used — each one works only once.'),
        hiddenTasks('code 1', 'code 2', 'code 3', 'code 4', 'code 5', 'code 6', 'code 7', 'code 8'),
      );
    },
  },
  {
    id: 'two-step',
    title: { title: 'Two-step sign-in setup key', icon: '📱' },
    description: 'The setup key behind an authenticator app, so you can move to a new phone.',
    body: body(
      plainField('Website or app', 'e.g. Microsoft, Amazon'),
      plainField('Account', 'the email or username'),
      field('Setup key', 'the long code shown beside the QR code'),
      callout(
        'Anyone with this key can make your sign-in codes. Keep it here, never in an email or a chat.',
      ),
    ),
  },
  {
    id: 'password',
    title: { title: 'Account login', icon: '🔐' },
    description: 'A username, a password and the answers to security questions.',
    body: body(
      plainField('Website', 'https://'),
      plainField('Username or email', ''),
      field('Password', 'password'),
      h2('Security questions'),
      field('Question 1', 'answer'),
      field('Question 2', 'answer'),
    ),
  },
  {
    id: 'bank',
    title: { title: 'Bank account', icon: '🏦' },
    description: 'Account and card details, and who to call when something goes wrong.',
    body: body(
      plainField('Bank', ''),
      field('Account number', '0000 0000 0000'),
      plainField('Branch / IFSC / sort code', ''),
      field('Debit card number', '0000 0000 0000 0000'),
      field('Card PIN', '0000'),
      plainField('Lost card helpline', ''),
    ),
  },
  {
    id: 'credit-card',
    title: { title: 'Credit card', icon: '💳' },
    description: 'Card number, expiry and security code, and who to call if it is lost.',
    body: body(
      plainField('Card', 'e.g. Visa ending 1234'),
      field('Card number', '0000 0000 0000 0000'),
      plainField('Name on card', ''),
      plainField('Expires', 'MM/YY'),
      field('Security code (CVV)', '000'),
      field('Card PIN', '0000'),
      plainField('Lost card helpline', ''),
      callout('Your bank will never ask for your PIN or security code. Nobody else should either.'),
    ),
  },
  {
    id: 'wifi',
    title: { title: 'Wi-Fi', icon: '📶' },
    description: 'Network names and passwords, for you and your guests.',
    body: body(
      plainField('Network name', ''),
      field('Password', 'password'),
      plainField('Router admin page', 'http://192.168.1.1'),
      field('Router admin password', 'password'),
    ),
  },
  {
    id: 'crypto',
    title: { title: 'Wallet recovery phrase', icon: '🪙' },
    description: 'The twelve or twenty-four words that bring back a crypto wallet.',
    body: body(
      plainField('Wallet', 'e.g. hardware wallet, app'),
      callout(
        'Whoever has these words has the wallet. Never type them into a website or share them with "support".',
      ),
      h2('Recovery phrase'),
      {
        type: 'orderedList',
        content: Array.from({ length: 12 }, () => ({
          type: 'listItem',
          content: [p(hidden('word'))],
        })),
      },
    ),
  },
  {
    id: 'id',
    title: { title: 'ID documents', icon: '🪪' },
    description: 'Passport, licence and national ID numbers, with a picture of each.',
    body: body(
      field('Passport number', 'number'),
      plainField('Passport expires', ''),
      field('Driving licence number', 'number'),
      field('National ID number', 'number'),
      p(
        text(
          'Add pictures of each document below — they are encrypted before they leave your device.',
        ),
      ),
    ),
  },
  {
    id: 'licences',
    title: { title: 'Software licences', icon: '💿' },
    description: 'Licence keys and the accounts they are registered to.',
    body: body(
      plainField('Product', ''),
      field('Licence key', 'XXXXX-XXXXX-XXXXX-XXXXX'),
      plainField('Registered to', ''),
      plainField('Bought on', ''),
    ),
  },
  {
    id: 'emergency',
    title: { title: 'Emergency information', icon: '🆘' },
    description: 'What somebody you trust would need to know if you could not tell them.',
    body: body(
      h2('Contacts'),
      plainField('Next of kin', ''),
      plainField('Doctor', ''),
      h2('Medical'),
      plainField('Blood type', ''),
      plainField('Allergies', ''),
      h2('Where things are'),
      p(text('Insurance policies, will, important papers…')),
    ),
  },
];
