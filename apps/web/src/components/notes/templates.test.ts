import { getSchema } from '@tiptap/core';
import { Node } from '@tiptap/pm/model';
import { describe, expect, it } from 'vitest';

import { buildExtensions } from './editor/extensions';
import { NOTE_TEMPLATES } from './templates';

/**
 * Every template through the editor's own schema. Tiptap answers a document
 * that fails its schema with an empty page and a console warning, so a broken
 * template is invisible until somebody picks it — six of nine once opened
 * blank over empty text nodes.
 */

const schema = getSchema(buildExtensions());

describe('note templates', () => {
  it.each(NOTE_TEMPLATES.map((template) => [template.id, template] as const))(
    '%s loads through the editor schema',
    (_id, template) => {
      const doc = Node.fromJSON(schema, template.body.doc);
      expect(() => doc.check()).not.toThrow();
      expect(doc.textContent.length).toBeGreaterThan(0);
    },
  );

  it('marks every placeholder for a secret value hidden', () => {
    const login = NOTE_TEMPLATES.find((template) => template.id === 'password');
    const doc = Node.fromJSON(schema, login!.body.doc);
    const hidden: string[] = [];
    doc.descendants((node) => {
      if (node.isText && node.marks.some((mark) => mark.type.name === 'secret')) {
        hidden.push(node.text ?? '');
      }
    });
    expect(hidden).toEqual(['password', 'answer', 'answer']);
  });

  it('comes in an even number, so the two-column grid never ends on a lone card', () => {
    expect(NOTE_TEMPLATES.length % 2).toBe(0);
    expect(new Set(NOTE_TEMPLATES.map((template) => template.id)).size).toBe(NOTE_TEMPLATES.length);
  });

  it('has no empty text node anywhere', () => {
    const empty = (node: { type: string; text?: string; content?: unknown[] }): boolean =>
      (node.type === 'text' && node.text === '') ||
      (node.content ?? []).some((child) => empty(child as typeof node));
    for (const template of NOTE_TEMPLATES) expect(empty(template.body.doc)).toBe(false);
  });
});
