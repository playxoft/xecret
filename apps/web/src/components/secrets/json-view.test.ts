import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { SecretSummary } from './types';
import {
  compactJson,
  JSON_VIEW_LINES,
  jsonEditToDraft,
  lineCount,
  looksLikeJson,
  prettyJson,
} from './json-view';
import { FormattedJson, ValueField } from './value-field';
import { TooltipProvider } from '@/components/ui';

/**
 * A JSON value, expanded in place to a formatted view, in a box resizable from
 * its bottom-right corner: at rest and in the editor, in the single table and
 * in the stacked view, which share the field.
 *
 * What is pinned: formatting changes whitespace and nothing else, so a large
 * number, an escape or a duplicated key reads exactly as stored; an unedited
 * formatted editor is the stored value byte for byte; an edit to a compact
 * value is saved compact; and the field offers the view for a value declared
 * JSON, or one that parses as an object or array, and for nothing else. The
 * editor's own wiring is read off the source in `screen-wiring.test.ts`.
 */

describe('formatting', () => {
  it('indents two spaces a level, one member a line', () => {
    expect(prettyJson('{"a":1,"b":[true,null,{"c":"d"}]}')).toBe(
      [
        '{',
        '  "a": 1,',
        '  "b": [',
        '    true,',
        '    null,',
        '    {',
        '      "c": "d"',
        '    }',
        '  ]',
        '}',
      ].join('\n'),
    );
  });

  it('keeps an empty object or array on one line', () => {
    expect(prettyJson('{"a":{},"b":[ ]}')).toBe('{\n  "a": {},\n  "b": []\n}');
  });

  it('copies every number, string and escape exactly, where a parse and print would not', () => {
    const value =
      '{"id":12345678901234567890,"ratio":1.0,"e":1e3,"name":"\\u00e9\\"q\\\\","k":1,"k":2}';
    const pretty = prettyJson(value)!;
    expect(pretty).toContain('"id": 12345678901234567890');
    expect(pretty).toContain('"ratio": 1.0');
    expect(pretty).toContain('"e": 1e3');
    expect(pretty).toContain('"name": "\\u00e9\\"q\\\\"');
    // Both values of a duplicated key are still there.
    expect(pretty).toContain('"k": 1');
    expect(pretty).toContain('"k": 2');
    // Which `JSON.stringify(JSON.parse(…))` would have lost.
    expect(JSON.stringify(JSON.parse(value), null, 2)).not.toContain('12345678901234567890');
  });

  it('leaves braces, commas and colons inside a string alone', () => {
    expect(prettyJson('{"sql":"a, b: {c}","arr":"[1,2]"}')).toBe(
      '{\n  "sql": "a, b: {c}",\n  "arr": "[1,2]"\n}',
    );
  });

  it('is undone by compacting, back to the value it started as', () => {
    const value = '{"a":[1,2,{"b":"c d"}],"e":"f"}';
    expect(compactJson(prettyJson(value)!)).toBe(value);
    expect(compactJson('{ "a" :\n\t1 }')).toBe('{"a":1}');
  });

  it('declines anything that is not JSON', () => {
    expect(prettyJson('{not json')).toBeNull();
    expect(compactJson('postgres://u:p@host/db')).toBeNull();
  });
});

describe('which values are offered the view', () => {
  it('is an object or an array that parses', () => {
    expect(looksLikeJson('{"a":1}')).toBe(true);
    expect(looksLikeJson('  [1, 2]')).toBe(true);
  });

  it('is not a bare number, string or word, nor anything that does not parse', () => {
    for (const value of ['42', '"text"', 'true', '{not json', 'sk_live_123', '']) {
      expect(looksLikeJson(value), value).toBe(false);
    }
  });
});

describe('an edit made in the formatted view', () => {
  const compact = '{"host":"db","port":5432}';

  it('is no change at all until something is typed: the stored bytes, exactly', () => {
    expect(jsonEditToDraft(compact, prettyJson(compact)!)).toBe(compact);
    // And a value stored in a layout of its own is kept in it.
    const spaced = '{ "host": "db" }';
    expect(jsonEditToDraft(spaced, prettyJson(spaced)!)).toBe(spaced);
  });

  it('is saved compact for a value stored compact, with only what was changed', () => {
    const edited = prettyJson(compact)!.replace('5432', '6543');
    expect(jsonEditToDraft(compact, edited)).toBe('{"host":"db","port":6543}');
  });

  it('is no change when only the whitespace moved, whatever layout the value was stored in', () => {
    expect(jsonEditToDraft(compact, `${prettyJson(compact)!}\n\n`)).toBe(compact);
    // A one-line value with spaces of its own: Enter pressed in the view is
    // not an edit, and the value is not rewritten across lines.
    const spaced = '{"host": "db", "port": 5432}';
    const pressedEnter = prettyJson(spaced)!.replace('"db",', '"db",\n');
    expect(jsonEditToDraft(spaced, pressedEnter)).toBe(spaced);
    // Nor is a value stored across lines, reflowed.
    const multiline = '{\n    "a": 1\n}';
    expect(jsonEditToDraft(multiline, '{ "a" :   1 }')).toBe(multiline);
  });

  it('keeps a value stored on one line on one line when it is really changed', () => {
    const spaced = '{"host": "db", "port": 5432}';
    const edited = prettyJson(spaced)!.replace('5432', '6543');
    const saved = jsonEditToDraft(spaced, edited);
    expect(saved).toBe('{"host":"db","port":6543}');
    expect(saved).not.toMatch(/[\r\n]/);
  });

  it('is saved as typed while it is not valid JSON, or for a value stored across lines', () => {
    const broken = prettyJson(compact)!.replace('}', '');
    expect(jsonEditToDraft(compact, broken)).toBe(broken);
    const multiline = '{\n    "host": "db"\n}';
    const edited = prettyJson(multiline)!.replace('db', 'cache');
    expect(jsonEditToDraft(multiline, edited)).toBe(edited);
  });
});

describe('the formatted box', () => {
  const pretty = prettyJson('{"a":1,"b":2}')!;

  function box(text: string): string {
    return renderToStaticMarkup(createElement(FormattedJson, { text, label: 'Value of CONFIG' }));
  }

  it('shows the formatted value, read-only and unwrapped', () => {
    const html = box(pretty);
    expect(html).toMatch(/<textarea[^>]*readOnly=""/i);
    expect(html).toContain('wrap="off"');
    expect(html).toContain('aria-label="Value of CONFIG"');
    expect(html).toContain('&quot;a&quot;: 1');
  });

  it('drags from its bottom-right corner: taller, and wider as far as its column', () => {
    const html = box(pretty);
    const classes = /class="([^"]*)"/.exec(html)?.[1] ?? '';
    const list = classes.split(/\s+/);
    // `resize` is both ways, and the browser's handle sits in the bottom-right
    // corner; `resize-y`, the field's own default, is gone.
    expect(list).toContain('resize');
    expect(list).not.toContain('resize-y');
    expect(list).toContain('overflow-auto');
    expect(list).toContain('max-w-full');
    expect(list).toContain('max-h-[70vh]');
  });

  it('opens on the whole value up to a screenful of lines, then scrolls', () => {
    expect(box(pretty)).toContain(`rows="${lineCount(pretty)}"`);
    const long = prettyJson(
      JSON.stringify(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, i]))),
    )!;
    expect(box(long)).toContain(`rows="${JSON_VIEW_LINES}"`);
  });
});

describe('the field, offering the view', () => {
  function field(over: Partial<Parameters<typeof ValueField>[0]> = {}): string {
    const secret: SecretSummary = {
      id: 'id-CONFIG',
      name: 'CONFIG',
      note: null,
      valueType: 'json',
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      createdBy: 'user-1',
      createdByServiceTokenId: null,
    };
    return renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ValueField, {
          secret,
          secretName: 'CONFIG',
          valueType: 'json',
          disabled: false,
          onReveal: async () => '{"a":1}',
          editing: false,
          draft: '',
          dirty: false,
          forgetToken: 0,
          prefilling: false,
          error: null,
          onEditOpen: () => {},
          onDraftChange: () => {},
          onEditCancel: () => {},
          onCommit: () => {},
          onHistory: () => {},
          ...over,
        }),
      ),
    );
  }

  it('for a value declared JSON, even masked: opening it is the audited reveal', () => {
    expect(field()).toContain('aria-label="Show CONFIG as formatted JSON"');
  });

  it('for a revealed string that parses as an object or an array', () => {
    expect(field({ valueType: 'string', revealed: '[1,2]' })).toContain(
      'aria-label="Show CONFIG as formatted JSON"',
    );
  });

  it('for nothing else', () => {
    expect(field({ valueType: 'string' })).not.toContain('formatted JSON');
    expect(field({ valueType: 'string', revealed: 'sk_live_123' })).not.toContain('formatted JSON');
  });

  it('in the editor too, for what is being typed', () => {
    const html = field({ valueType: 'string', editing: true, draft: '{"a":1}' });
    expect(html).toContain('aria-label="Show CONFIG as formatted JSON"');
  });

  it('on an environment’s line of a stacked row as well, naming the environment', () => {
    const html = field({ environment: { name: 'Staging', isProduction: false } });
    expect(html).toContain('aria-label="Show CONFIG in Staging as formatted JSON"');
  });
});
