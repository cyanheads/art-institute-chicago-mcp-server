/**
 * @fileoverview Plain-text pages and phrase positions in the museum's catalogue HTML.
 * @module services/aic/catalogue-text
 */

import { displayText, htmlToText, inlineText } from './aic-text.js';

interface Part {
  length: number;
  part: string;
  start: number;
}

interface Run {
  end: number;
  part: string | undefined;
}

/** Skip quoted attribute values, including a class or label containing the letters " id=". */
function sectionId(tag: string): string | undefined {
  for (const match of tag.matchAll(
    /"[^"]*(?:"|$)|'[^']*(?:'|$)|\sid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi,
  )) {
    const id = match[1] ?? match[2] ?? match[3];
    if (id !== undefined) return inlineText(id).trim() || undefined;
  }
  return undefined;
}

/**
 * A single coordinate system for the outline, page slices and original wording of hits.
 * Keep unlabelled runs (e.g. the lead-in to 464158), but never invent part names for them.
 * Bound each tag at the next angle bracket so repeated openers cannot rescan the same suffix.
 */
function parseSection(html: string, trackMatches: boolean) {
  const source = html.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  const points: string[] = [];
  const parts: Part[] = [];
  const runs: Run[] = [];
  const stack: (Part | undefined)[] = [];
  let cursor = 0;

  function append(end: number) {
    const text = displayText(htmlToText(source.slice(cursor, end), 'keep'));
    if (!text.trim()) return;
    if (points.length) points.push('\n', '\n');
    for (const point of text) points.push(point);
    if (trackMatches) runs.push({ end: points.length, part: stack.at(-1)?.part });
  }

  function close() {
    const part = stack.pop();
    if (part) part.length = Math.max(0, points.length - part.start);
  }

  for (const tag of source.matchAll(/<\/?section(?=[\s/>])[^<>]*>/gi)) {
    append(tag.index);
    cursor = tag.index + tag[0].length;
    if (tag[0][1] === '/') {
      close();
      continue;
    }
    const id = sectionId(tag[0]);
    const start = points.length ? points.length + 2 : 0;
    const part = id ? { part: id, start, length: 0 } : undefined;
    if (part) parts.push(part);
    stack.push(part);
    if (tag[0].endsWith('/>')) close();
  }
  append(source.length);
  while (stack.length) close();
  return { points, parts, runs };
}

/**
 * Normalize plain-text museum copy without splitting `<section>` tags into parts.
 * Runs `displayText` before and after `htmlToText`: line separators (U+2028) and
 * invisible characters (U+FEFF/U+200B) normalize before line trimming so paragraphs
 * round-trip through CommonMark cleanly, while the outer pass still strips controls
 * decoded from numeric HTML entities.
 */
function parsePlainText(raw: string) {
  const text = displayText(htmlToText(displayText(raw), 'keep'));
  const points: string[] = [];
  if (text.trim()) {
    for (const point of text) points.push(point);
  }
  return { points, parts: [] as Part[], runs: [] as Run[] };
}

function partKey(name: string): string {
  return name.toLowerCase().replace(/[\s_-]+/g, '');
}

/** Fold one source point at a time so decompositions and dropped marks never shift the offset. */
function fold(point: string): string {
  if (point.charCodeAt(0) < 128) return point.toLowerCase();
  if (/[\p{Pd}−]/u.test(point)) return '-';
  if (/[‘’‚‛′‹›ʼ＇]/u.test(point)) return "'";
  if (/[“”„‟″«»＂]/u.test(point)) return '"';
  return point.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().toUpperCase().toLowerCase();
}

interface Match {
  excerpt: string;
  offset: number;
  part?: string;
}

/**
 * KMP keeps repeated prefixes linear even when a long phrase almost matches at every position.
 * The ring remembers the source point at the start of the last needle-length run of folded
 * points. Excerpts have a fixed width even for a very long or frequently overlapping match.
 */
function findMatches(
  points: string[],
  runs: Run[],
  start: number,
  length: number,
  offset: number,
  find: string,
) {
  const needle = [...Array.from(displayText(find), fold).join('')];
  const matches: Match[] = [];
  if (!needle.length) return matches;
  const prefix = new Uint32Array(needle.length);
  for (let i = 1, j = 0; i < needle.length; i++) {
    while (j && needle[i] !== needle[j]) j = prefix[j - 1] as number;
    if (needle[i] === needle[j]) j++;
    prefix[i] = j;
  }

  const positions = new Uint32Array(needle.length);
  let seen = 0;
  let matched = 0;
  let run = 0;
  for (let i = offset; i < length; i++) {
    for (const char of fold(points[start + i] as string)) {
      positions[seen++ % needle.length] = i;
      while (matched && needle[matched] !== char) matched = prefix[matched - 1] as number;
      if (needle[matched] === char) matched++;
      if (matched !== needle.length) continue;
      matched = prefix[matched - 1] as number;
      const hit = positions[seen % needle.length] as number;
      if (matches.at(-1)?.offset === hit) continue;
      while (run < runs.length && (runs[run] as Run).end <= start + hit) run++;
      const part = runs[run]?.part;
      matches.push({
        offset: hit,
        ...(part ? { part } : {}),
        excerpt: points
          .slice(start + Math.max(0, hit - 32), start + Math.min(length, hit + 64))
          .join(''),
      });
    }
  }
  return matches;
}

interface Selection {
  find?: string | undefined;
  limit: number;
  offset: number;
  parseParts?: boolean | undefined;
  part?: string | undefined;
}

/** Resolve a part against this section's outline (when enabled), then page and search in that same scope. */
export function readCatalogueText(
  content: string,
  { find, part, offset, limit, parseParts = true }: Selection,
) {
  const { points, parts, runs } = parseParts
    ? parseSection(content, Boolean(find))
    : parsePlainText(content);
  const key = part && partKey(part);
  const selected = part
    ? (parts.find((item) => item.part === part) ?? parts.find((item) => partKey(item.part) === key))
    : undefined;
  if (part && !selected) return { available: parts.map((item) => item.part) };
  const start = selected?.start ?? 0;
  const length = selected?.length ?? points.length;
  const end = Math.min(offset + limit, length);
  return {
    outline: parts.map(({ part, length }) => ({ part, length })),
    ...(selected ? { part: selected.part } : {}),
    text: points.slice(start + offset, start + end).join(''),
    total_length: length,
    offset,
    ...(end < length ? { next_offset: end } : {}),
    ...(find ? { matches: findMatches(points, runs, start, length, offset, find) } : {}),
  };
}
