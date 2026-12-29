import type { NoteDoc } from './types';

/**
 * A page as Markdown — the readable half of an export, which any text editor
 * opens in twenty years' time without xecret.
 *
 * Hidden text comes out as plain text: the export is the person taking their
 * own secrets out, deliberately, after being told the file will be readable.
 * Pictures and attachments come out as links to the files written beside the
 * page in the same archive, named by `fileName`.
 */

export interface MarkdownOptions {
  /** The archive path a file is written at, or null to mention it by name only. */
  fileName?: (fileId: string, name: string) => string | null;
}

function escapeText(value: string): string {
  return value.replace(/([\\`*_[\]#>|])/g, '\\$1');
}

function inline(node: NoteDoc): string {
  if (node.type === 'hardBreak') return '  \n';
  if (node.type !== 'text') return (node.content ?? []).map(inline).join('');
  let out = escapeText(node.text ?? '');
  for (const mark of node.marks ?? []) {
    if (mark.type === 'bold') out = `**${out}**`;
    else if (mark.type === 'italic') out = `*${out}*`;
    else if (mark.type === 'strike') out = `~~${out}~~`;
    else if (mark.type === 'code') out = `\`${node.text ?? ''}\``;
    else if (mark.type === 'underline') out = `<u>${out}</u>`;
    else if (mark.type === 'highlight') out = `==${out}==`;
    else if (mark.type === 'link' && typeof mark.attrs?.['href'] === 'string') {
      out = `[${out}](${mark.attrs['href']})`;
    }
  }
  return out;
}

function inlineOf(node: NoteDoc): string {
  return (node.content ?? []).map(inline).join('');
}

function block(node: NoteDoc, depth: number, options: MarkdownOptions): string {
  const indent = '  '.repeat(depth);
  switch (node.type) {
    case 'paragraph':
      return inlineOf(node);
    case 'heading': {
      const level = typeof node.attrs?.['level'] === 'number' ? node.attrs['level'] : 1;
      return `${'#'.repeat(Math.min(3, Math.max(1, level)))} ${inlineOf(node)}`;
    }
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return (node.content ?? [])
        .map((item, index) => {
          const marker =
            node.type === 'orderedList'
              ? `${index + 1}.`
              : node.type === 'taskList'
                ? `- [${item.attrs?.['checked'] === true ? 'x' : ' '}]`
                : '-';
          const [first, ...rest] = item.content ?? [];
          const head = first ? block(first, depth + 1, options) : '';
          const tail = rest.map((child) => block(child, depth + 1, options)).join('\n');
          return `${indent}${marker} ${head}${tail ? `\n${tail}` : ''}`;
        })
        .join('\n');
    case 'blockquote':
      return (node.content ?? [])
        .map((child) => block(child, depth, options))
        .join('\n\n')
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
    case 'codeBlock':
      return `\`\`\`\n${(node.content ?? []).map((child) => child.text ?? '').join('')}\n\`\`\``;
    case 'horizontalRule':
      return '---';
    case 'table': {
      const rows = (node.content ?? []).map((row) =>
        (row.content ?? []).map((cell) =>
          (cell.content ?? [])
            .map((child) => block(child, 0, options))
            .join(' ')
            .replace(/\|/g, '\\|'),
        ),
      );
      if (rows.length === 0) return '';
      const width = Math.max(...rows.map((row) => row.length));
      const line = (row: string[]) =>
        `| ${Array.from({ length: width }, (_, i) => row[i] ?? '').join(' | ')} |`;
      return [
        line(rows[0]!),
        `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
        ...rows.slice(1).map(line),
      ].join('\n');
    }
    case 'secureImage':
    case 'attachment': {
      const fileId = typeof node.attrs?.['fileId'] === 'string' ? node.attrs['fileId'] : '';
      const name =
        typeof node.attrs?.['name'] === 'string'
          ? node.attrs['name']
          : typeof node.attrs?.['caption'] === 'string' && node.attrs['caption'] !== ''
            ? node.attrs['caption']
            : node.type === 'secureImage'
              ? 'picture'
              : 'attachment';
      const path = options.fileName?.(fileId, name) ?? null;
      if (path === null)
        return `*[${node.type === 'secureImage' ? 'Picture' : 'File'}: ${escapeText(name)}]*`;
      return node.type === 'secureImage'
        ? `![${escapeText(name)}](${path})`
        : `[${escapeText(name)}](${path})`;
    }
    default:
      return inlineOf(node);
  }
}

/** The page's title as a heading, then its body. */
export function toMarkdown(title: string, doc: NoteDoc, options: MarkdownOptions = {}): string {
  const body = (doc.content ?? [])
    .map((node) => block(node, 0, options))
    .filter((chunk) => chunk !== '')
    .join('\n\n');
  return `# ${title || 'Untitled'}\n\n${body}\n`;
}

/** Every word of a page, for the in-browser search. */
export function plainText(doc: NoteDoc): string {
  const parts: string[] = [];
  const walk = (node: NoteDoc): void => {
    if (node.text) parts.push(node.text);
    if (typeof node.attrs?.['caption'] === 'string') parts.push(node.attrs['caption']);
    if (typeof node.attrs?.['name'] === 'string') parts.push(node.attrs['name']);
    node.content?.forEach(walk);
  };
  walk(doc);
  return parts.join(' ');
}
