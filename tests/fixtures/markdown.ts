/**
 * @fileoverview CommonMark readers for assertions about rendered tool content.
 * @module tests/fixtures/markdown
 */
import MarkdownIt, { type Token } from 'markdown-it';

const markdown = new MarkdownIt('commonmark');

/** Visible text, including image alt text, after CommonMark parses the response. */
export function markdownText(source: string): string {
  const text = (tokens: Token[]): string =>
    tokens
      .map((token) => {
        if (token.children) return text(token.children);
        if (token.type === 'text' || token.type === 'code_inline') return token.content;
        if (token.type === 'softbreak' || token.type === 'hardbreak') return '\n';
        return '';
      })
      .join('');
  return markdown
    .parse(source, {})
    .filter((token) => token.type === 'inline')
    .map((token) => text(token.children ?? []))
    .join('\n');
}

/** Parsed Markdown, for assertions distinguishing authored markup from upstream text. */
export function markdownHtml(source: string): string {
  return markdown.render(source);
}

/** One leaf block of a CommonMark parse, where it sits, and the text it renders. */
export interface MarkdownBlock {
  /** Enclosing containers, outermost first: `bullet_list`, `ordered_list`, `list_item`, `blockquote`. */
  containers: string[];
  /**
   * The text as rendered: a hard break reads as LF and a soft break as the
   * space it renders as, so a line survives only where the Markdown keeps it;
   * emphasis, link, and HTML markup drop out, as rendering removes them.
   */
  text: string;
  /** `heading`, `paragraph`, `fence`, `code_block`, `html_block`, or `hr`. */
  type: string;
}

const CONTAINERS = new Set(['blockquote', 'bullet_list', 'list_item', 'ordered_list']);

/** Rendered text of inline tokens, a hard break as LF and a soft break as a space. */
function renderedText(tokens: Token[]): string {
  return tokens
    .map((token) => {
      if (token.type === 'hardbreak') return '\n';
      if (token.type === 'softbreak') return ' ';
      if (token.type === 'text' || token.type === 'code_inline') return token.content;
      return token.children ? renderedText(token.children) : '';
    })
    .join('');
}

/** The paragraph of a bullet-list item `depth` levels deep that renders `text`. */
export const bulletItem = (text: string, depth = 1): MarkdownBlock => ({
  containers: Array.from({ length: depth }, () => ['bullet_list', 'list_item']).flat(),
  type: 'paragraph',
  text,
});

/** The leaf blocks a CommonMark parse of `source` yields, in order, for assertions on block structure. */
export function markdownBlocks(source: string): MarkdownBlock[] {
  const tokens = markdown.parse(source, {});
  const open: string[] = [];
  const blocks: MarkdownBlock[] = [];
  for (const [index, token] of tokens.entries()) {
    const type = token.type.replace(/_(?:open|close)$/, '');
    if (CONTAINERS.has(type)) {
      if (token.nesting === 1) open.push(type);
      else open.pop();
    } else if (token.nesting === 1) {
      blocks.push({
        containers: [...open],
        type,
        text: renderedText(tokens[index + 1]?.children ?? []),
      });
    } else if (token.nesting === 0 && token.type !== 'inline') {
      blocks.push({ containers: [...open], type, text: token.content });
    }
  }
  return blocks;
}
