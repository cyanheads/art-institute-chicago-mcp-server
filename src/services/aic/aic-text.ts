/**
 * @fileoverview Pure helpers shared by the Art Institute service and the tool
 * definitions: input preprocessors for form-client blanks, spelled numbers and
 * booleans, and comma lists, HTML-to-text conversion, markdown-safe rendering
 * of upstream text, upstream URL and image-id screening, constructed IIIF and
 * web URLs, search ranking text, query classification and stop-word and
 * punctuation removal, vocabulary filter routing,
 * placeholder-year screening, and search-window paging.
 * @module services/aic/aic-text
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import type { AltImage, ArtworkImage, ImageRights, RawThumbnail } from './types.js';

// --- Input preprocessing -----------------------------------------------------

/** Trim before ISO validation without losing the date format in the published schema. */
export const calendarDate = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim() || undefined : value),
  z.iso.date().optional(),
);

/** A blank (empty or whitespace-only) string from a form client means "unset". */
export const blankAsUnset = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    schema,
  );

/**
 * `blankAsUnset` for a number input, which also reads a string as the number it
 * spells. The framework's repair of spelled scalars never reaches a preprocessed
 * field, so its rule is applied here: only where `String(n)` gives the trimmed
 * text back (`"5"`, `"-500"`; not `"05"`, `"1e3"`, `"5.0"`). Any other value
 * reaches `schema` as sent, so it fails with that schema's own error.
 */
export const numberInput = <T extends z.ZodType<number | undefined>>(schema: T) =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const text = value.trim();
    if (text === '') return;
    const number = Number(text);
    return Number.isFinite(number) && String(number) === text ? number : value;
  }, schema);

/** `numberInput` for a boolean input, where exactly `"true"` and `"false"`, trimmed, spell a value. */
export const booleanInput = <T extends z.ZodType<boolean | undefined>>(schema: T) =>
  z.preprocess((value) => {
    switch (typeof value === 'string' ? value.trim() : value) {
      case '':
        return;
      case 'true':
        return true;
      case 'false':
        return false;
      default:
        return value;
    }
  }, schema);

/**
 * Accepts an array or a comma-joined string. String elements are trimmed and
 * blanks dropped, `mapItem` canonicalizes each string element, duplicates are
 * dropped (first occurrence kept), and the list is cut to `max + 1` so an
 * oversized list fails with one bounded `.max()` issue instead of one per element.
 */
export function listInput<T extends z.ZodType>(
  schema: T,
  max: number,
  mapItem: (item: string) => unknown = (item) => item,
) {
  return z.preprocess((value) => {
    const items = typeof value === 'string' ? value.split(',') : value;
    if (!Array.isArray(items)) return value;
    const seen = new Set<unknown>();
    const out: unknown[] = [];
    for (const raw of items) {
      let item: unknown = raw;
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed === '') continue;
        item = mapItem(trimmed);
      }
      if (seen.has(item)) continue;
      seen.add(item);
      out.push(item);
      if (out.length > max) break;
    }
    return out;
  }, schema);
}

/** ID lists accept at most 1,000 supplied entries and 100,000 comma-string characters. */
export function idListInput<T extends z.ZodType>(schema: T, mapItem: (item: string) => unknown) {
  return z.preprocess(
    (value, ctx) => {
      if (typeof value === 'string' && value.length > 100_000) {
        ctx.addIssue({
          code: 'custom',
          message: 'Supply at most 100,000 characters in an ID list.',
        });
        return z.NEVER;
      }
      const items = typeof value === 'string' ? value.split(',') : value;
      if (Array.isArray(items) && items.length > 1000) {
        ctx.addIssue({
          code: 'custom',
          message: 'Supply at most 1,000 ID entries, including blanks and duplicates.',
        });
        return z.NEVER;
      }
      return items;
    },
    listInput(schema, 1000, mapItem),
  );
}

/** Maps an artwork id string, or an artic.edu artwork page URL, to its numeric id. */
export function artworkIdItem(item: string): unknown {
  if (/^\d+$/.test(item)) return Number(item);
  const match = /^https?:\/\/(?:www\.)?artic\.edu\/artworks\/(\d+)(?:[/?#].*)?$/i.exec(item);
  return match ? Number(match[1]) : item;
}

/** Maps a numeric id string to a number; anything else passes through to fail validation. */
export function numericIdItem(item: string): unknown {
  return /^\d+$/.test(item) ? Number(item) : item;
}

/** The vocabulary index stores one ordinary space at each word break. */
const vocabularySpaces = (value: string) => value.replace(/\s+/gu, ' ');

/**
 * Optional vocabulary filter (every vocabulary but gallery): trimmed, blank →
 * unset, composed to NFC (every stored title is precomposed, so a decomposed
 * spelling matches nothing), and a `pc-`/`tm-` id prefix upper-cased.
 */
export function vocabularyInput(maxLength: number) {
  return z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const trimmed = vocabularySpaces(value.trim()).normalize('NFC');
    if (trimmed === '') return;
    return /^(pc|tm)-\d+$/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
  }, z.string().max(maxLength).optional());
}

/**
 * Optional gallery filter: trimmed, blank → unset, composed to NFC as
 * `vocabularyInput` is, and a bare number (`240`, `211a`) → `Gallery 240`.
 */
export function galleryInput(maxLength: number) {
  return z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const trimmed = vocabularySpaces(value.trim()).normalize('NFC');
    if (trimmed === '') return;
    return /^\d+[a-z]?$/i.test(trimmed) ? `Gallery ${trimmed}` : trimmed;
  }, z.string().max(maxLength).optional());
}

// --- Upstream value normalization --------------------------------------------

/** A string field the upstream left empty (`""`, whitespace) is absent. */
export function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * An HTML-bearing upstream field converted to plain text; absent when nothing
 * remains. `sourceBreaks` is `htmlToText`'s: `'keep'` for a field whose single
 * newlines separate entries, such as inscriptions.
 */
export function htmlField(
  value: unknown,
  sourceBreaks: 'fold' | 'keep' = 'fold',
): string | undefined {
  const raw = nonEmpty(value);
  if (raw === undefined) return;
  const text = htmlToText(raw, sourceBreaks);
  return text === '' ? undefined : text;
}

/** The non-empty strings of an upstream string array (absent or null → empty). */
export function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    : [];
}

/** The integers of an upstream number array (absent or null → empty). */
export function integerList(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((v): v is number => Number.isInteger(v)) : [];
}

export const YEAR_MIN = -8000;
export const YEAR_MAX = 2100;

/**
 * A year inside `[-8000, 2100]`, else absent. A handful of records carry
 * placeholder values (`-1824528578`, `5000001`) that would read as facts.
 */
export function plausibleYear(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= YEAR_MIN &&
    value <= YEAR_MAX
    ? value
    : undefined;
}

/** A finite number, else absent. */
export function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Keys of `T` whose value type admits `undefined`. */
type MaybeUndefinedKeys<T> = { [K in keyof T]: undefined extends T[K] ? K : never }[keyof T];

/**
 * Drops the keys whose value is `undefined`, typing them as optional — the shape
 * an absent upstream field takes under `exactOptionalPropertyTypes`.
 */
export function definedOnly<T extends Record<string, unknown>>(
  fields: T,
): Omit<T, MaybeUndefinedKeys<T>> & {
  [K in MaybeUndefinedKeys<T>]?: Exclude<T[K], undefined>;
} {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Omit<T, MaybeUndefinedKeys<T>> & { [K in MaybeUndefinedKeys<T>]?: Exclude<T[K], undefined> };
}

// --- Character classes built from code points --------------------------------

/** A code point as a regex `\uXXXX` escape, built at runtime so source stays ASCII. */
const esc = (codePoint: number) => `\\u${codePoint.toString(16).padStart(4, '0')}`;

/** Line terminators beyond CR/LF: NEL, LINE SEPARATOR, PARAGRAPH SEPARATOR. */
const EXTRA_LINE_BREAKS = `${esc(0x85)}${esc(0x2028)}${esc(0x2029)}`;

/** Bidi controls: ALM, LRM, RLM, LRE..RLO, LRI..PDI. */
const BIDI_CONTROLS = `${esc(0x61c)}${esc(0x200e)}${esc(0x200f)}${esc(0x202a)}-${esc(0x202e)}${esc(0x2066)}-${esc(0x2069)}`;

/** C1 controls (DEL through APC). */
const C1_CONTROLS = `${esc(0x7f)}-${esc(0x9f)}`;

/**
 * Invisible characters with no rendering role: ZERO WIDTH SPACE, WORD JOINER,
 * and BOM. ZWNJ, ZWJ, and the variation selectors carry meaning in scripts and
 * emoji, so they stay.
 */
const INVISIBLE = `${esc(0x200b)}${esc(0x2060)}${esc(0xfeff)}`;

/** Unicode tag characters (U+E0000–U+E007F), matched as their UTF-16 surrogate pairs. */
const TAG_CHARACTERS = `${esc(0xdb40)}[${esc(0xdc00)}-${esc(0xdc7f)}]`;

const LINE_BREAKS = new RegExp(`\\r\\n|[\\r\\n${EXTRA_LINE_BREAKS}]`, 'g');

/** C0 controls except tab (CR/LF are replaced before this runs), C1, bidi, invisible, tag characters. */
const UNSAFE_INLINE = new RegExp(
  `[${esc(0)}-${esc(8)}${esc(0xb)}-${esc(0x1f)}${C1_CONTROLS}${BIDI_CONTROLS}${INVISIBLE}]|${TAG_CHARACTERS}`,
  'g',
);

/** C0 controls except tab and LF, C1, bidi, invisible, tag characters. */
const UNSAFE_BLOCK = new RegExp(
  `[${esc(0)}-${esc(8)}${esc(0xb)}${esc(0xc)}${esc(0xe)}-${esc(0x1f)}${C1_CONTROLS}${BIDI_CONTROLS}${INVISIBLE}]|${TAG_CHARACTERS}`,
  'g',
);

/** Runs of spaces, tabs, and no-break spaces within one line. */
const INLINE_WHITESPACE = new RegExp(`[ \\t${esc(0xa0)}]+`, 'g');

/**
 * Characters a printed URL never carries raw: brackets, angle brackets, quotes,
 * backtick, whitespace and line breaks, C0, C1, bidi, invisible, tag characters.
 */
const URL_UNSAFE = new RegExp(
  `[\\[\\]<>"'\`\\s${esc(0)}-${esc(0x1f)}${C1_CONTROLS}${BIDI_CONTROLS}${INVISIBLE}]|${TAG_CHARACTERS}`,
  'g',
);

// --- HTML to text ------------------------------------------------------------

/** A `Map`, so an entity named for an `Object` member (`&constructor;`) finds nothing. */
const NAMED_ENTITIES = new Map<string, number>([
  ['Aacute', 0xc1],
  ['Acirc', 0xc2],
  ['Agrave', 0xc0],
  ['AMP', 0x26],
  ['Aring', 0xc5],
  ['Atilde', 0xc3],
  ['Auml', 0xc4],
  ['Ccedil', 0xc7],
  ['Eacute', 0xc9],
  ['Ecirc', 0xca],
  ['Egrave', 0xc8],
  ['Euml', 0xcb],
  ['GT', 0x3e],
  ['Iacute', 0xcd],
  ['Icirc', 0xce],
  ['Iuml', 0xcf],
  ['LT', 0x3c],
  ['Ntilde', 0xd1],
  ['Oacute', 0xd3],
  ['Ocirc', 0xd4],
  ['Oslash', 0xd8],
  ['Ouml', 0xd6],
  ['QUOT', 0x22],
  ['Uacute', 0xda],
  ['Ucirc', 0xdb],
  ['Ugrave', 0xd9],
  ['Uuml', 0xdc],
  ['aacute', 0xe1],
  ['acirc', 0xe2],
  ['agrave', 0xe0],
  ['amp', 0x26],
  ['apos', 0x27],
  ['aring', 0xe5],
  ['atilde', 0xe3],
  ['auml', 0xe4],
  ['bdquo', 0x201e],
  ['bull', 0x2022],
  ['ccedil', 0xe7],
  ['copy', 0xa9],
  ['deg', 0xb0],
  ['eacute', 0xe9],
  ['ecirc', 0xea],
  ['egrave', 0xe8],
  ['emsp', 0x2003],
  ['ensp', 0x2002],
  ['euml', 0xeb],
  ['frac12', 0xbd],
  ['gt', 0x3e],
  ['hellip', 0x2026],
  ['iacute', 0xed],
  ['icirc', 0xee],
  ['iexcl', 0xa1],
  ['iquest', 0xbf],
  ['iuml', 0xef],
  ['laquo', 0xab],
  ['ldquo', 0x201c],
  ['lsquo', 0x2018],
  ['lt', 0x3c],
  ['mdash', 0x2014],
  ['middot', 0xb7],
  ['nbsp', 0x20],
  ['ndash', 0x2013],
  ['ntilde', 0xf1],
  ['oacute', 0xf3],
  ['ocirc', 0xf4],
  ['oslash', 0xf8],
  ['ouml', 0xf6],
  ['quot', 0x22],
  ['raquo', 0xbb],
  ['rdquo', 0x201d],
  ['reg', 0xae],
  ['rsquo', 0x2019],
  ['sbquo', 0x201a],
  ['szlig', 0xdf],
  ['thinsp', 0x2009],
  ['times', 0xd7],
  ['trade', 0x2122],
  ['uacute', 0xfa],
  ['ucirc', 0xfb],
  ['ugrave', 0xf9],
  ['uuml', 0xfc],
]);

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, body: string) => {
    let codePoint: number | undefined;
    if (body[0] === '#') {
      codePoint =
        body[1] === 'x' || body[1] === 'X'
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
    } else {
      codePoint = NAMED_ENTITIES.get(body);
    }
    return codePoint !== undefined && codePoint > 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint)
      : match;
  });
}

/** Reads attributes once; an unterminated quote ends the scan rather than restarting it. */
function citationHref(tag: string): string | undefined {
  let cursor = 2;
  while (cursor < tag.length - 1) {
    while (/\s/.test(tag[cursor] ?? '')) cursor++;
    const nameStart = cursor;
    while (cursor < tag.length - 1 && !/[\s=/>]/.test(tag[cursor] ?? '')) cursor++;
    const name = tag.slice(nameStart, cursor).toLowerCase();
    while (/\s/.test(tag[cursor] ?? '')) cursor++;
    if (tag[cursor] !== '=') {
      if (cursor === nameStart) cursor++;
      continue;
    }
    cursor++;
    while (/\s/.test(tag[cursor] ?? '')) cursor++;
    const quote = tag[cursor];
    let value: string;
    if (quote === '"' || quote === "'") {
      const end = tag.indexOf(quote, cursor + 1);
      if (end === -1) return;
      value = tag.slice(cursor + 1, end);
      cursor = end + 1;
    } else {
      const valueStart = cursor;
      while (cursor < tag.length - 1 && !/\s/.test(tag[cursor] ?? '')) cursor++;
      value = tag.slice(valueStart, cursor);
    }
    if (name === 'href') return anchorUrl(decodeEntities(value));
  }
  return;
}

/**
 * An anchor's decoded destination, with a path that starts with a single `/`
 * resolved on the museum's site. That slash ends the fixed origin's authority,
 * so nothing in the path can name another host.
 */
function anchorUrl(decoded: string): string | undefined {
  return citationUrl(/^\/(?!\/)/.test(decoded) ? `${WEB_ORIGIN}${decoded}` : decoded);
}

/** A decoded citation destination; absent unless it is a safe absolute HTTP(S) URL. */
function citationUrl(decoded: string): string | undefined {
  if (
    !/^https?:\/\//i.test(decoded) ||
    /[\s\\<>"']/.test(decoded) ||
    decoded.search(UNSAFE_INLINE) !== -1
  )
    return;
  return httpUrl(decoded);
}

/**
 * Converts HTML to plain text with paragraphs, table boundaries, and safe
 * citation URLs: an anchor's destination follows its text as `(url)`, a path
 * resolved on the museum's site, and a literal `<scheme://…>` span is text
 * rendered `(url)` in its place. A single source newline folds to a space, as
 * HTML renders it, or with `sourceBreaks` `'keep'` stays a line break; blank-line
 * paragraphs survive either way. Text, href, and span entities decode once,
 * after tag recognition, so encoded markup stays data. Tags stop at the next
 * angle bracket; attribute scans and comment stripping make bounded progress on
 * malformed openers.
 */
export function htmlToText(html: string, sourceBreaks: 'fold' | 'keep' = 'fold'): string {
  const singleBreak = sourceBreaks === 'keep' ? '\n' : ' ';
  const source = html.replace(/<!--[\s\S]*?(?:-->|$)/g, '').replace(/\s+/g, (run) => {
    const breaks = run.match(/\r\n|[\r\n]/g)?.length ?? 0;
    return breaks > 1 ? '\n\n' : breaks === 1 ? singleBreak : run;
  });
  const parts: string[] = [];
  const anchors: (string | undefined)[] = [];
  let cursor = 0;
  for (const match of source.matchAll(/<\/?([a-z][a-z0-9]*)\b[^<>]*>/gi)) {
    parts.push(decodeEntities(source.slice(cursor, match.index)));
    const tag = match[0];
    const name = match[1]?.toLowerCase();
    const closing = tag[1] === '/';
    if (!closing && tag.startsWith('://', 1 + (name?.length ?? 0))) {
      const url = citationUrl(decodeEntities(tag.slice(1, -1)));
      if (url !== undefined) parts.push(`(${url})`);
    } else if (name === 'a') {
      if (closing) {
        const href = anchors.pop();
        if (href !== undefined) parts.push(` (${href})`);
      } else anchors.push(citationHref(tag));
    } else if (name === 'tr') {
      if (closing) parts.push('\n');
    } else if (name === 'br' || name === 'li' || name === 'ul' || name === 'ol') {
      parts.push('\n');
    } else if (name === 'td' || name === 'th') {
      parts.push(' ');
    } else if (closing && /^(?:p|div|blockquote|h[1-6])$/.test(name ?? '')) {
      parts.push('\n\n');
    }
    cursor = match.index + tag.length;
  }
  parts.push(decodeEntities(source.slice(cursor)));
  return parts
    .join('')
    .split('\n')
    .map((line) => line.replace(INLINE_WHITESPACE, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// --- Rendering upstream text in format() -------------------------------------

/** Normalize line breaks and strip display controls before rendering or counting text offsets. */
export function displayText(text: string): string {
  return text.replace(LINE_BREAKS, '\n').replace(UNSAFE_BLOCK, '');
}

/**
 * Upstream text for an inline markdown slot in a list item, after a bold label
 * or not: line breaks (CR, CRLF, NEL, LINE SEPARATOR, PARAGRAPH SEPARATOR) read
 * as LF and kept, C0/C1 control, bidi control, and invisible characters
 * stripped, then escaped for literal CommonMark rendering. The encoder writes
 * each break as a hard break and escapes block markers at each line start, so
 * the value's lines stay inside its item. A slot a line break would end, such
 * as a heading, flattens first with `inlineSafe(inlineText(text))`, as does one
 * whose authored text touches the value's end, such as `(type)`: a `)` after a
 * last line of digits opens an ordered list.
 */
export function inlineSafe(text: string): string {
  return escapeMarkdownInline(displayText(text));
}

/** One line of text with display controls removed, before Markdown rendering. */
export function inlineText(text: string): string {
  return text.replace(LINE_BREAKS, ' ').replace(UNSAFE_INLINE, '');
}

/**
 * Upstream free text as a markdown blockquote: line structure kept, control,
 * bidi, and invisible characters stripped, and each line rendered literally.
 */
export function quoteBlock(text: string): string {
  return displayText(text)
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${escapeMarkdownInline(line)}`))
    .join('\n');
}

/**
 * A Markdown link with a URL label: brackets, angle brackets,
 * quotes, backticks, whitespace, line breaks, and control, bidi, and invisible
 * characters percent-encoded, so an upstream URL cannot break out of its list
 * item or carry markup. Existing percent-escapes are untouched. Parentheses
 * stay: the framework wraps the target in angle brackets.
 */
export function printableUrl(url: string): string {
  const target = url.replace(URL_UNSAFE, (char) =>
    char === "'" ? '%27' : encodeURIComponent(char),
  );
  return markdownLink(target, target);
}

// --- Constructed URLs --------------------------------------------------------

/** The museum's public site: artwork pages, and the base of the paths its catalog text links to. */
const WEB_ORIGIN = 'https://www.artic.edu';

export const FALLBACK_IIIF_URL = 'https://www.artic.edu/iiif/2';
export const API_BASE_URL = 'https://api.artic.edu/api/v1';

/** The host the API's envelope reports for IIIF today, which the built-in base shares. */
const IIIF_HOST = new URL(FALLBACK_IIIF_URL).host;

/** The uuid shape of the API's `image_id` and `alt_image_ids` values. */
const IMAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An upstream URL kept as received when its scheme is `http:` or `https:`; anything else is absent. */
export function httpUrl(value: unknown): string | undefined {
  const raw = nonEmpty(value);
  if (raw === undefined) return;
  const protocol = URL.parse(raw)?.protocol;
  return protocol === 'http:' || protocol === 'https:' ? raw : undefined;
}

/**
 * The envelope's IIIF base, kept as received when it is `https:` on the
 * museum's IIIF host; anything else, or no base, is the built-in base.
 */
export function iiifBaseUrl(value: unknown): string {
  const raw = nonEmpty(value);
  if (raw === undefined) return FALLBACK_IIIF_URL;
  const url = URL.parse(raw);
  return url?.protocol === 'https:' && url.host === IIIF_HOST ? raw : FALLBACK_IIIF_URL;
}

/** An upstream image id in the API's uuid shape; anything else is absent and builds no URL. */
export function iiifImageId(value: unknown): string | undefined {
  return typeof value === 'string' && IMAGE_ID.test(value) ? value : undefined;
}

/** The artwork's public page (301s to the slugged URL). */
export function artworkWebUrl(id: number): string {
  return `${WEB_ORIGIN}/artworks/${id}`;
}

/** The article's public page (301s to the slugged URL). */
export function articleWebUrl(id: number): string {
  return `${WEB_ORIGIN}/articles/${id}`;
}

/** IIIF manifest URL; the museum publishes manifests for public-domain works. */
export function manifestUrl(id: number): string {
  return `${API_BASE_URL}/artworks/${id}/manifest.json`;
}

/** The museum's display width in px, which `url` requests of any source at least that wide. */
export const DISPLAY_WIDTH = 843;

/** The width in px `url_large` requests, twice the display width. */
const LARGE_WIDTH = 1686;

/** How a notice says what `url` asks for on an image whose width is unknown. */
export const UNSIZED_URL = `requests ${DISPLAY_WIDTH} px, which the museum refuses for a source narrower than that`;

/** {@link UNSIZED_URL} for a notice naming `images` images: `its url …` for one, `the url of each …` for more. */
export function unsizedUrlClause(images: number): string {
  return `${images === 1 ? 'its url' : 'the url of each'} ${UNSIZED_URL}`;
}

/** IIIF image URL scaled to `width` pixels wide. */
export function iiifImageUrl(iiifUrl: string, imageId: string, width: number): string {
  return `${iiifUrl}/${imageId}/full/${width},/0/default.jpg`;
}

/** IIIF `info.json` URL for an image. */
export function iiifInfoUrl(iiifUrl: string, imageId: string): string {
  return `${iiifUrl}/${imageId}/info.json`;
}

/** A source image width the IIIF server can be asked for: a positive safe integer; anything else is unknown. */
export function sourceWidth(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * The constructed URLs of one image and its IIIF `info.json`. The IIIF server
 * refuses a size above the source (403), so `url` asks for the display width or
 * the source width when that is narrower; it never upscales, so `url_large` is
 * built only for a public-domain source at least 1686 px wide (in-copyright
 * requests redirect). An unknown width builds both as for a wide source.
 */
export function iiifImageLinks(
  iiifUrl: string,
  imageId: string,
  isPublicDomain: boolean,
  width?: number,
): AltImage {
  const known = sourceWidth(width);
  return {
    url: iiifImageUrl(iiifUrl, imageId, Math.min(DISPLAY_WIDTH, known ?? DISPLAY_WIDTH)),
    ...(isPublicDomain &&
      (known ?? LARGE_WIDTH) >= LARGE_WIDTH && {
        url_large: iiifImageUrl(iiifUrl, imageId, LARGE_WIDTH),
      }),
    iiif_info_url: iiifInfoUrl(iiifUrl, imageId),
  };
}

/**
 * The primary image of an artwork: its image links, sized by the thumbnail's
 * width (the source's), and the reuse status. The base64 `lqip` thumbnail is
 * never carried.
 */
export function buildImage(
  iiifUrl: string,
  imageId: string | undefined,
  isPublicDomain: boolean,
  thumbnail: RawThumbnail | null | undefined,
): ArtworkImage | undefined {
  if (!imageId) return;
  const rights: ImageRights = isPublicDomain ? 'public_domain' : 'in_copyright';
  const altText = nonEmpty(thumbnail?.alt_text);
  const width = finiteNumber(thumbnail?.width);
  const height = finiteNumber(thumbnail?.height);
  return {
    ...iiifImageLinks(iiifUrl, imageId, isPublicDomain, width),
    ...(altText !== undefined && { alt_text: altText }),
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
    rights,
  };
}

// --- Search ranking text -----------------------------------------------------

/**
 * A letter, a number, or a symbol such as `©`, `★`, or an emoji. The index keeps
 * some symbols as tokens (`★` finds the work whose text holds it) and drops
 * others (`☆` finds nothing), and no Unicode class separates the two, so every
 * symbol counts as a term. Punctuation and currency and math signs (`&`, `$`,
 * `×`) do not.
 */
const TERM_CHARACTER = /[\p{L}\p{N}\p{So}\p{Extended_Pictographic}]/u;

/** Scans from an opening `"` past its matching `"` (respecting `\"` escapes) or end of string. */
function skipStraightQuoted(text: string, start: number): number {
  let j = start + 1;
  while (j < text.length) {
    if (text[j] === '\\' && j + 1 < text.length) {
      j += 2;
      continue;
    }
    if (text[j] === '"') return j + 1;
    j++;
  }
  return j;
}

/**
 * Normalizes balanced curly double quotes (`“…”`, `„…“`, `„…”`) and guillemets
 * (`«…»`) to straight double quotes (`"…"`) so Elasticsearch reads them as
 * phrases and `rankingText` strips them. Scans left to right ($O(n \log n)$
 * worst case via binary search over closed pairs): top-level straight-quoted
 * segments not enclosed by a matched typographic pair pass verbatim (`\"`
 * escapes and unterminated quotes included), two stacks match outermost
 * non-overlapping pairs, inner `"` becomes `' '`, trailing odd `\` runs get a
 * trailing `' '` so they cannot escape the emitted closing `"`, pairs whose
 * inner text holds no {@link TERM_CHARACTER} stay unwrapped (with any inner `"`
 * replaced by `' '` so no unmatched `"` remains), and unpaired, inch/prime, and
 * single-quote marks stay untouched.
 */
export function normalizePhraseQuotes(text: string): string {
  const curly: { ch: '“' | '„'; index: number }[] = [];
  const guillemet: number[] = [];
  const pairs: { open: number; close: number }[] = [];

  const record = (open: number, close: number) => {
    let lo = 0;
    let hi = pairs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((pairs[mid]?.open ?? 0) <= open) lo = mid + 1;
      else hi = mid;
    }
    const prev = lo > 0 ? pairs[lo - 1] : undefined;
    if (prev && open < prev.close) return;
    pairs.length = lo;
    pairs.push({ open, close });
  };

  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    if (ch === '"' && curly.length === 0 && guillemet.length === 0) {
      i = skipStraightQuoted(text, i);
      continue;
    }

    if (ch === '„') {
      curly.push({ ch: '„', index: i });
    } else if (ch === '“') {
      if (curly.at(-1)?.ch === '„') {
        const open = curly.pop();
        if (open) record(open.index, i);
      } else {
        curly.push({ ch: '“', index: i });
      }
    } else if (ch === '”') {
      const open = curly.pop();
      if (open) record(open.index, i);
    } else if (ch === '«') {
      guillemet.push(i);
    } else if (ch === '»') {
      const open = guillemet.pop();
      if (open !== undefined) record(open, i);
    }
    i++;
  }

  if (pairs.length === 0) return text;

  // Discard any pair starting inside a top-level straight-quoted segment not
  // enclosed by an earlier matched pair (for example after an unclosed `“`).
  const kept: { open: number; close: number }[] = [];
  let pairIdx = 0;
  for (let i = 0; i < text.length && pairIdx < pairs.length; ) {
    const next = pairs[pairIdx];
    if (next && i === next.open) {
      kept.push(next);
      pairIdx++;
      i = next.close + 1;
      continue;
    }
    if (text[i] === '"') {
      const end = skipStraightQuoted(text, i);
      while (pairIdx < pairs.length && (pairs[pairIdx]?.open ?? text.length) < end) {
        pairIdx++;
      }
      i = end;
      continue;
    }
    i++;
  }

  if (kept.length === 0) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const { open, close } of kept) {
    parts.push(text.slice(cursor, open));
    let inner = text.slice(open + 1, close).replaceAll('"', ' ');
    if (!TERM_CHARACTER.test(inner)) {
      parts.push(`${text[open]}${inner}${text[close]}`);
    } else {
      let backslashes = 0;
      for (let k = inner.length - 1; k >= 0 && inner[k] === '\\'; k--) backslashes++;
      if (backslashes % 2 === 1) inner += ' ';
      parts.push(`"${inner}"`);
    }
    cursor = close + 1;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

/** Word breaks for `rankingText`: whitespace, and NUL, which the API trims from the ends of `q`. */
const WORD_BREAKS = new RegExp(`[\\s${esc(0)}]+`);

/** A `q` the API reads as a color search: `#` and exactly six hex digits. */
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/**
 * The text a search sends as `q`, the API's ranking input, beside its must
 * clause; `''` means send no `q`. The API makes three things in `q` required
 * over fewer fields than the must clause searches, which would cut the total:
 * a `"`-quoted segment (an unterminated quote runs to the end), a
 * space-separated word whose first character is an ASCII digit, and a `q` that
 * is exactly `#` and six hex digits (a color search). So quotes become word
 * breaks, digit-led words are dropped, the remaining words are joined with
 * single spaces, and a color-shaped remainder sends nothing. Every other
 * operator in `q` only ranks and stays.
 */
export function rankingText(query: string): string {
  const text = query
    .replaceAll('"', ' ')
    .split(WORD_BREAKS)
    .filter((word) => word !== '' && !/^[0-9]/.test(word))
    .join(' ');
  return HEX_COLOR.test(text) ? '' : text;
}

/** Elasticsearch's `_english_` stop list, the 33 words the index's text fields drop. */
const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'but',
  'by',
  'for',
  'if',
  'in',
  'into',
  'is',
  'it',
  'no',
  'not',
  'of',
  'on',
  'or',
  'such',
  'that',
  'the',
  'their',
  'then',
  'there',
  'these',
  'they',
  'this',
  'to',
  'was',
  'will',
  'with',
]);

/**
 * A query split the way `simple_query_string` reads it: a `"`-quoted phrase (an
 * unterminated quote runs to the end), a parenthesis, a word, or a run of AND
 * separators (whitespace and plus signs). A backslash quotes the next character
 * in a word or phrase, so an escaped plus does not split a literal term.
 */
const QUERY_TOKENS =
  /"[^"\\]*(?:\\[\s\S][^"\\]*)*\\?"?|[()]|(?:[^ \t\n\r"()+\\]|\\[\s\S])+|\\|[+ \t\n\r]+/g;

/**
 * A name split into its words as typed: a `"`-quoted phrase, a word, or a run of
 * whitespace. A `match` clause reads no query syntax, so a parenthesis stays in
 * the word it touches.
 */
const NAME_WORDS = /"[^"]*(?:"|$)|[^ \t\n\r"]+|[ \t\n\r]+/g;

/** A word that is letters, then optionally `'s` or `’s`, then optionally trailing `,;:.!?`. */
const STOP_WORD_FORM = /^([a-z]+)(?:['’]s)?[,;:.!?]*$/i;

/** The letters of a `STOP_WORD_FORM` word, lowercased (`The,` reads `the`, `A.` reads `a`). */
const stopWordBase = (token: string) => STOP_WORD_FORM.exec(token)?.[1]?.toLowerCase();

const isStopWord = (token: string) => STOP_WORDS.has(stopWordBase(token) ?? '');

const isQueryWhitespace = (token: string | undefined) => /^[ \t\n\r]+$/.test(token ?? '');

/** An explicit AND and any whitespace beside it form one separator. */
const isAndJoin = (token: string | undefined) => /^[ \t\n\r]*\+/.test(token ?? '');

/** A word made only of `simple_query_string` syntax: AND, NOT, OR, and grouping. */
const SYNTAX_WORD = /^[+|\-() \t\n\r]+$/;

/**
 * What one `QUERY_TOKENS` token is to the search. A `term` is a word or quoted
 * phrase holding a `TERM_CHARACTER`; `syntax` is a word made only of
 * `+ | - ( )`; every other word or phrase is `noise`: punctuation, symbols such
 * as `&`, `/`, `—`, `×`, a lone combining mark, `""`, and the `*` and `~` forms
 * (`*`, `-*`, `*~`). Beside a term, a noise word can only empty an AND search.
 */
function queryTokenKind(token: string): 'space' | 'term' | 'syntax' | 'noise' {
  if (isQueryWhitespace(token)) return 'space';
  if (TERM_CHARACTER.test(token)) return 'term';
  return SYNTAX_WORD.test(token) ? 'syntax' : 'noise';
}

const isTerm = (token: string) => queryTokenKind(token) === 'term';

/** A noise word outside a quoted phrase; phrases always stay as typed. */
const isNoiseWord = (token: string) => !token.startsWith('"') && queryTokenKind(token) === 'noise';

/**
 * What a search query gives text search to match: `terms` when a word or quoted
 * phrase holds a letter, number, or symbol (`TERM_CHARACTER`); `match_all` when the
 * query is exactly `*`, which matches every record; `no_terms` otherwise. A
 * query with no term matches nothing, every record (`-*`), or an unrelated
 * subset (`*~`).
 */
export function classifyQuery(query: string): 'terms' | 'match_all' | 'no_terms' {
  const words = (query.match(QUERY_TOKENS) ?? []).filter((token) => !isQueryWhitespace(token));
  if (words.length === 1 && words[0] === '*') return 'match_all';
  return words.some(isTerm) ? 'terms' : 'no_terms';
}

/**
 * `tokens` without each token `drop` selects, by the token and its index, each
 * with one adjacent separator when a term remains. Prefer a preceding explicit
 * AND so removing a term before an OR or exclusion never leaves a dangling plus.
 */
function leaveOut(
  tokens: string[],
  drop: (token: string, index: number) => boolean,
  mode: 'name' | 'query' = 'name',
): string[] {
  const kept: string[] = [];
  let dropped = false;
  let afterAnd = false;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] ?? '';
    if (!drop(token, index)) {
      kept.push(token);
      afterAnd = mode === 'query' && isAndJoin(token);
      continue;
    }
    dropped = true;
    const next = tokens[index + 1];
    if (afterAnd) {
      kept.pop();
      afterAnd = false;
    } else if (isQueryWhitespace(next) || (mode === 'query' && isAndJoin(next))) index++;
    else if (isQueryWhitespace(kept.at(-1))) kept.pop();
  }
  return dropped && kept.some(isTerm) ? kept : tokens;
}

/**
 * The query an every-field must clause sends. The index's analyzed text fields
 * drop English stop words and punctuation, but its keyword and numeric fields
 * searched beside them keep each as an exact term almost no record holds (8
 * works are titled one stop word, such as `A`, and `&` alone matches none), so
 * either left in the AND clause empties the search. First each noise word
 * outside a quoted phrase (`&`, `/`, `—`, `-*`; see `queryTokenKind`) is left
 * out, then each word that is a stop word, ignoring case, trailing `,;:.!?`, and a
 * trailing `'s` or `’s`. A required word joined with + counts like a spaced
 * one. Each step applies only when a term remains. A word ends
 * at a parenthesis as the parser's does (`QUERY_TOKENS`), and the parentheses
 * stay: `(Jean Patchett), New York` sends `(Jean Patchett)New York`. Phrases,
 * syntax words, and words carrying an operator (`-the`, `the*`, `monet|the`)
 * stay as typed, so a query of stop words alone, of stop words and syntax
 * (`the | a`), or with no term at all (`&`, `*`) is returned unchanged.
 */
export function withoutStopWords(query: string): string {
  const tokens = query.match(QUERY_TOKENS) ?? [];
  return leaveOut(leaveOut(tokens, isNoiseWord, 'query'), isStopWord, 'query').join('');
}

/** Articles a credit seldom starts with, left out as a bare first word (`the Monet`). */
const LEADING_ARTICLES = new Set(['the', 'a', 'an']);

/**
 * The text an `artist` match clause sends. `artist_titles` requires a leading or
 * inner stop word and ignores a trailing one, so a stop word the credit holds
 * narrows the match to that credit (`Will Wilson` 1 work, `Wilson` 138) and one
 * it lacks empties it (`the Monet` matched nothing). The name is split into its
 * words as typed, periods included (`NAME_WORDS`), and its noise words are left
 * out as `withoutStopWords` leaves them. Then the first word goes only when it is
 * a bare `the`, `a`, or `an`, and a later word only when it is a stop word other
 * than an inner `and` or the initial `a` or `A.`; each goes with the whitespace after it (or, at
 * the end, before it). A name of stop words alone keeps them. The cost: a credit
 * that holds a dropped word matches every credit sharing its other words (`The
 * Moros` 13 works for its 2).
 */
export function artistMatchText(name: string): string {
  const words = leaveOut(name.match(NAME_WORDS) ?? [], isNoiseWord);
  if (!words.some((word) => isTerm(word) && !isStopWord(word))) return words.join('');
  const first = words.findIndex((word) => !isQueryWhitespace(word));
  const last = words.findLastIndex(isTerm);
  return leaveOut(words, (word, index) => {
    const base = stopWordBase(word);
    if (base === undefined || !STOP_WORDS.has(base)) return false;
    if (index === first) return LEADING_ARTICLES.has(base) && !word.includes('.');
    return base !== 'a' && !(base === 'and' && index < last);
  }).join('');
}

/** An unquoted conjunction between name terms can indicate separately credited partners. */
export function hasInnerArtistAnd(name: string): boolean {
  const terms = (name.match(NAME_WORDS) ?? []).filter(isTerm);
  return terms.slice(1, -1).some((word) => word.toLowerCase() === 'and');
}

/**
 * Lucene matches the entire keyword. Allow words around a firm name joined by
 * "and" or "&" within one credit (Adler & Sullivan, Architects). The keyword
 * index also folds à to a. Keep that alternative on the whole credit because
 * a bare A can be an initial, even in a name with a conjunction.
 */
export function artistCreditPattern(name: string): string | undefined {
  if (!/\s(?:and|a)\s/i.test(name)) return;
  // Keep an internal & in mixed credits (Sackett & Wilhelms Litho. & Prt. Co.).
  const tokens = (name.match(NAME_WORDS) ?? []).filter((word) => word === '&' || isTerm(word));
  const firstTerm = tokens.findIndex(isTerm);
  const lastTerm = tokens.findLastIndex(
    (word) => isTerm(word) && (!isStopWord(word) || stopWordBase(word) === 'a'),
  );
  const words = tokens.slice(firstTerm, lastTerm + 1);
  if (!words.some((word) => !isStopWord(word) && isTerm(word))) return;
  let conjunction = false;
  let bareA = false;
  const parts = words.map((word, index) => {
    const lower = word.toLowerCase();
    if (index > 0 && index < words.length - 1) {
      if (lower === 'and') {
        conjunction = true;
        return '(and|\\&)';
      }
      if (lower === 'a') bareA = true;
    }
    const literal = word.endsWith(',') ? word.slice(0, -1) : word;
    return Array.from(literal, regexLiteral).join('');
  });
  if (!conjunction && !bareA) return;
  const first = parts[0];
  const prefix = first && LEADING_ARTICLES.has(first.toLowerCase()) ? `(${parts.shift()} )?` : '';
  const suffix = parts.at(-1)?.endsWith('.') ? '' : '\\.?';
  const credit = `${prefix}${parts.join(',? ')}${suffix}`;
  return bareA ? credit : `(.* )?${credit}([ ,].*)?`;
}

// --- Vocabulary routing ------------------------------------------------------

/** Vocabularies `artic_lookup_vocabulary` lists, and the keyword field each aggregates. */
export const VOCABULARY_FIELDS = {
  department: 'department_title.keyword',
  artwork_type: 'artwork_type_title.keyword',
  style: 'style_titles.keyword',
  subject: 'subject_titles.keyword',
  classification: 'classification_titles.keyword',
  material: 'material_titles.keyword',
  technique: 'technique_titles.keyword',
  theme: 'theme_titles.keyword',
  place_of_origin: 'place_of_origin.keyword',
  gallery: 'gallery_title.keyword',
} as const;

export type Vocabulary = keyof typeof VOCABULARY_FIELDS;

/**
 * Every vocabulary, each also the `artic_search_artworks` filter of the same
 * name, in the field table's order (the order filter clauses are sent in).
 */
export const VOCABULARY_FILTERS = [
  'department',
  'artwork_type',
  'style',
  'subject',
  'classification',
  'material',
  'technique',
  'theme',
  'place_of_origin',
  'gallery',
] as const satisfies readonly Vocabulary[];

const ID_ROUTES: Partial<Record<Vocabulary, { field: string; numeric?: true; pattern: RegExp }>> = {
  department: { pattern: /^PC-\d+$/, field: 'department_id' },
  artwork_type: { pattern: /^\d+$/, field: 'artwork_type_id', numeric: true },
  style: { pattern: /^TM-\d+$/, field: 'style_ids' },
  subject: { pattern: /^TM-\d+$/, field: 'subject_ids' },
  classification: { pattern: /^TM-\d+$/, field: 'classification_ids' },
};

/**
 * The `[xX]` class of a letter with one-character lower and upper forms, plus
 * the letter itself when it is neither (a title-case letter such as `ǅ`), so
 * the class always matches the letter as written; `undefined` for any other
 * character.
 */
function casePairClass(char: string): string | undefined {
  const lower = char.toLowerCase();
  const upper = char.toUpperCase();
  if (lower === upper || lower.length !== 1 || upper.length !== 1) return;
  return `[${lower}${upper}${char === lower || char === upper ? '' : char}]`;
}

/** A character as a Lucene regex literal: letters, digits, and whitespace as-is, anything else backslash-escaped. */
function regexLiteral(char: string): string {
  return /^[\p{L}\p{N}\s]$/u.test(char) ? char : `\\${char}`;
}

/** Disjoint Lucene classes shared by whole titles and substring lookups. */
function punctuationClass(char: string): string | undefined {
  if ("'‘’".includes(char)) return "['‘’]";
  if ('-‐‑–—'.includes(char)) return '[-‐‑–—]';
  return undefined;
}

/**
 * Query clause for one vocabulary filter value. An id (`PC-n`, `TM-n`, an
 * artwork type number) routes to the exact id field. A title matches the
 * keyword field whole, since the index stores every value as written, through
 * `term` with `case_insensitive`, which folds ASCII letters only; a title
 * holding an apostrophe, dash or non-ASCII cased letter goes as a regexp with
 * those characters in classes. The place index already folds all three.
 */
export function vocabularyFilterClause(filter: Vocabulary, value: string): Record<string, unknown> {
  const idRoute = ID_ROUTES[filter];
  if (idRoute?.pattern.test(value)) {
    return { term: { [idRoute.field]: idRoute.numeric ? Number(value) : value } };
  }
  const field = VOCABULARY_FIELDS[filter];
  if (filter !== 'place_of_origin') {
    let pattern = '';
    let needsRegexp = false;
    for (const char of value) {
      const group =
        punctuationClass(char) ?? (char.charCodeAt(0) > 0x7f ? casePairClass(char) : undefined);
      if (group) needsRegexp = true;
      pattern += group ?? regexLiteral(char);
    }
    if (needsRegexp) {
      return { regexp: { [field]: { value: pattern, case_insensitive: true } } };
    }
  }
  return { term: { [field]: { value, case_insensitive: true } } };
}

/**
 * Each ASCII letter, in either case, mapped to its `contains` class: both cases
 * plus every precomposed letter in U+00C0–U+024F and U+1E00–U+1EFF whose
 * canonical decomposition is that letter with marks, runs of three or more
 * code points written as ranges. No two letters' classes share a character,
 * which keeps the include regex's automaton as small as the text: one accented
 * range shared by every class lets a 25-letter `contains` pass the search
 * backend's determinization limit.
 */
const FOLDED_LETTER_CLASSES: ReadonlyMap<string, string> = (() => {
  const members = new Map<string, number[]>();
  for (const [from, to] of [
    [0x41, 0x24f],
    [0x1e00, 0x1eff],
  ] as const) {
    for (let code = from; code <= to; code++) {
      const base = /^([A-Za-z])\p{M}*$/u.exec(String.fromCodePoint(code).normalize('NFD'))?.[1];
      if (base) members.set(base.toLowerCase(), [...(members.get(base.toLowerCase()) ?? []), code]);
    }
  }
  const classes = new Map<string, string>();
  for (const [letter, codes] of members) {
    let body = '';
    for (let start = 0; start < codes.length; ) {
      let end = start;
      while (codes[end + 1] === (codes[end] ?? 0) + 1) end++;
      const run = codes.slice(start, end + 1).map((code) => String.fromCodePoint(code));
      body += run.length >= 3 ? `${run[0]}-${run.at(-1)}` : run.join('');
      start = end + 1;
    }
    classes.set(letter, `[${body}]`).set(letter.toUpperCase(), `[${body}]`);
  }
  return classes;
})();

/** Combining marks following an ASCII letter: the accents `contains` ignores. */
const ASCII_LETTER_MARKS = /([A-Za-z])\p{M}+/gu;

/**
 * Lucene `include` regex matching values that contain `text`, ignoring case
 * and accents. Accents on ASCII letters are dropped (`côte` reads as `cote`),
 * and each ASCII letter becomes the class of its cases and accented forms, so
 * `e` also matches `é` or `Ẽ` in that position, never another letter. Any other
 * cased letter becomes its case pair. Apostrophes, dashes and spacing follow
 * the whole-title rules. Other punctuation stays literal.
 */
export function containsPattern(text: string): string {
  const folded = text.normalize('NFD').replace(ASCII_LETTER_MARKS, '$1').normalize('NFC');
  let pattern = '';
  for (const char of vocabularySpaces(folded)) {
    pattern +=
      FOLDED_LETTER_CLASSES.get(char) ??
      punctuationClass(char) ??
      casePairClass(char) ??
      regexLiteral(char);
  }
  return `.*${pattern}.*`;
}

// --- Paging ------------------------------------------------------------------

/** Anonymous callers reach only `offset + limit <= 1000` of any search. */
export const SEARCH_WINDOW = 1000;

/** Most rows a search page returns, and most agent ids one call attempts: the API's page and `ids` maximum (101 is refused). Divides the 1,000-match window. */
export const PAGE_MAX = 100;

export const WINDOW_NOTICE =
  'Only the first 1,000 matches are reachable; narrow the search with filters to see the rest.';

export interface PageWindow {
  /** The page's first match, counted from 1 over the whole result. */
  firstMatch: number;
  /**
   * `inside` the window, `crossing` match 1,000 (the page holds only the rows
   * up to it), or `beyond` it: no row of the page is reachable.
   */
  position: 'inside' | 'crossing' | 'beyond';
  /** The paging the search sends. The API refuses a page that ends past the window, so a crossing page asks for the rows left. */
  request: { from: number; limit: number } | { limit: number; page: number };
}

/** Where a page stands against the search window. */
export function pageWindow(page: number, limit: number): PageWindow {
  const from = (page - 1) * limit;
  const firstMatch = from + 1;
  if (from >= SEARCH_WINDOW) return { firstMatch, position: 'beyond', request: { page, limit } };
  return from + limit > SEARCH_WINDOW
    ? { firstMatch, position: 'crossing', request: { from, limit: SEARCH_WINDOW - from } }
    : { firstMatch, position: 'inside', request: { page, limit } };
}

export interface PageInfo {
  has_more: boolean;
  next_page?: number;
  /** True when matches remain but the next page would start past the 1,000-match window. */
  windowExhausted: boolean;
}

/**
 * Paging state for a page-based search. `next_page` is present only when more
 * matches exist and the next page starts inside the search window. `limit: 0`
 * (counts only) reports `has_more` whenever anything matched.
 */
export function pageInfo(total: number, page: number, limit: number): PageInfo {
  if (limit === 0) return { has_more: total > 0, windowExhausted: false };
  const hasMore = Math.min(page * limit, SEARCH_WINDOW) < total;
  if (!hasMore) return { has_more: false, windowExhausted: false };
  return pageWindow(page + 1, limit).position === 'beyond'
    ? { has_more: true, windowExhausted: true }
    : { has_more: true, next_page: page + 1, windowExhausted: false };
}

/**
 * What a page says when matches remain past the window: that the window cut it
 * short, when it did, and that the rest are out of reach. A crossing page that
 * reaches the last match is short because nothing is left, so it says nothing.
 */
export function windowNotices(total: number, page: number, limit: number): string[] {
  if (!pageInfo(total, page, limit).windowExhausted) return [];
  const { firstMatch, position } = pageWindow(page, limit);
  return position === 'crossing'
    ? [
        `Page ${page} starts at match ${firstMatch} and holds only the rows that remain inside the first 1,000 matches, so it is shorter than the limit of ${limit}.`,
        WINDOW_NOTICE,
      ]
    : [WINDOW_NOTICE];
}
