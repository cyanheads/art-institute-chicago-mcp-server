/**
 * @fileoverview Tests for the pure Art Institute text helpers: input
 * preprocessors, upstream value normalizers, HTML-to-text, markdown-safe
 * rendering, constructed URLs, vocabulary routing, and search-window paging.
 * @module tests/services/aic-text.test
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { rankingParam, simpleQuery } from '@/services/aic/aic-query.js';
import {
  articleWebUrl,
  artistCreditPattern,
  artistMatchText,
  artworkIdItem,
  artworkWebUrl,
  blankAsUnset,
  booleanInput,
  buildImage,
  classifyQuery,
  containsPattern,
  definedOnly,
  FALLBACK_IIIF_URL,
  finiteNumber,
  galleryInput,
  htmlField,
  htmlToText,
  httpUrl,
  idListInput,
  iiifBaseUrl,
  iiifImageId,
  iiifImageLinks,
  iiifImageUrl,
  iiifInfoUrl,
  inlineSafe,
  inlineText,
  integerList,
  listInput,
  manifestUrl,
  nonEmpty,
  normalizePhraseQuotes,
  numberInput,
  numericIdItem,
  pageInfo,
  pageWindow,
  plausibleYear,
  printableUrl,
  quoteBlock,
  rankingText,
  SEARCH_WINDOW,
  sourceWidth,
  stringList,
  unsizedUrlClause,
  VOCABULARY_FIELDS,
  VOCABULARY_FILTERS,
  vocabularyFilterClause,
  vocabularyInput,
  WINDOW_NOTICE,
  windowNotices,
  withoutStopWords,
} from '@/services/aic/aic-text.js';
import { asLines, MULTI_LINE_VALUES } from '../fixtures/aic-tool-kit.js';
import {
  bulletItem,
  type MarkdownBlock,
  markdownBlocks,
  markdownHtml,
  markdownText,
} from '../fixtures/markdown.js';

const IIIF = 'https://www.artic.edu/iiif/2';

/** A string built from code points, keeping control characters out of the source text. */
const chars = (...codePoints: number[]) => String.fromCodePoint(...codePoints);

/** `[hex label, code point]` rows for `it.each`. */
const codePointRows = (...codePoints: number[]) =>
  codePoints.map((codePoint) => [codePoint.toString(16).toUpperCase(), codePoint] as const);

/** ZERO WIDTH SPACE, BOM, WORD JOINER, and tag characters (first, `A`, last). */
const INVISIBLE = codePointRows(0x200b, 0xfeff, 0x2060, 0xe0000, 0xe0041, 0xe007f);

// Vitest can only check elapsed time after these synchronous tests return. Their CPU bounds apply during the run.
const cpuTest = { timeout: 0 };

/** Thread CPU milliseconds `work` takes, which test files running beside it cannot inflate. */
const cpuMs = (work: () => void) => {
  const start = process.threadCpuUsage();
  work();
  const { user, system } = process.threadCpuUsage(start);
  return (user + system) / 1000;
};

/**
 * Thread CPU per `convert` call at each doubling size from 5k to 320k characters,
 * the fastest of five samples, each sample converting the same 320k total
 * characters so the smallest size still measures above the clock's resolution.
 * The cap applies to that fixed total at every size before the next runs, so a
 * quadratic scan fails at the first size it overruns, within seconds; a per-call
 * cap would let it run the whole span first. The full-span ratio stays under 256
 * (linear is 64, quadratic 4,096). The 5k baseline is timed again beside the
 * largest size and the least of two pairings counts, since a baseline timed once
 * can run on a faster core than the large size and fail linear work.
 */
const expectLinearTime = (make: (size: number) => string, convert: (text: string) => unknown) => {
  const smallest = 5000;
  const largest = smallest * 64;
  const perCallMs = (size: number, text: string) => {
    const runs = largest / size;
    const sample = () =>
      cpuMs(() => {
        for (let run = 0; run < runs; run++) convert(text);
      });
    const ms = Math.min(...Array.from({ length: 5 }, sample));
    expect(ms, `${runs} × ${size} characters`).toBeLessThan(500);
    return ms / runs;
  };
  const base = make(smallest);
  convert(base);
  perCallMs(smallest, base);
  for (let size = smallest * 2; size < largest; size *= 2) {
    const text = make(size);
    convert(text);
    perCallMs(size, text);
  }
  const text = make(largest);
  convert(text);
  const growth = Math.min(
    ...Array.from({ length: 2 }, () => perCallMs(largest, text) / perCallMs(smallest, base)),
  );
  expect(growth).toBeLessThan(256);
};

/** A stored style title, precomposed (NFC) as every stored vocabulary value is, and decomposed (NFD). */
const NFC_TITLE = 'wiener werkstätte';
const NFD_TITLE = NFC_TITLE.normalize('NFD');

describe('blankAsUnset', () => {
  const optionalText = blankAsUnset(z.string().max(5).optional());

  it.each(['', ' ', '   ', '\t\n', ' '.trim()])('reads %j as unset', (blank) => {
    expect(optionalText.parse(blank)).toBeUndefined();
  });

  it('passes a populated string through untouched', () => {
    expect(optionalText.parse(' ab ')).toBe(' ab ');
  });

  it('applies the field default when the input is blank', () => {
    expect(blankAsUnset(z.number().int().default(10)).parse('')).toBe(10);
    expect(blankAsUnset(z.number().int().default(10)).parse('   ')).toBe(10);
    expect(blankAsUnset(z.boolean().default(false)).parse('')).toBe(false);
  });

  it('reads a blank on an optional number or array as unset', () => {
    expect(blankAsUnset(z.number().int().optional()).parse('')).toBeUndefined();
    expect(blankAsUnset(z.array(z.string()).optional()).parse('')).toBeUndefined();
  });

  it('does not coerce non-blank values', () => {
    expect(blankAsUnset(z.number().optional()).safeParse('7').success).toBe(false);
    expect(blankAsUnset(z.number().optional()).parse(0)).toBe(0);
    expect(blankAsUnset(z.boolean().optional()).parse(false)).toBe(false);
  });

  it('still enforces the wrapped schema on populated input', () => {
    expect(optionalText.safeParse('toolong').success).toBe(false);
  });
});

/** Strings that spell a number, beside the number. */
const SPELLED_NUMBERS = [
  ['5', 5],
  ['-500', -500],
  ['2.5', 2.5],
  ['0', 0],
  [' 5 ', 5],
  ['\t7\n', 7],
  ['9007199254740991', 9007199254740991],
  // The form `String` itself gives a number this large.
  ['1e+21', 1e21],
] as const;

/** Strings that spell a boolean, beside the boolean. */
const SPELLED_BOOLEANS = [
  ['true', true],
  ['false', false],
  [' true ', true],
  ['\tfalse\n', false],
] as const;

/** Strings that spell neither. */
const SPELL_NEITHER = [
  'abc',
  '05',
  '+5',
  '5.0',
  '2.50',
  '.5',
  '5.',
  '1e3',
  '1e21',
  '0x10',
  '0b1',
  '-0',
  '- 5',
  '1,000',
  '1_000',
  '5n',
  '5 6',
  'Infinity',
  '-Infinity',
  'NaN',
  '9007199254740993',
  chars(0xff15),
  'TRUE',
  'True',
  'yes',
  'on',
  't r u e',
  'null',
  'undefined',
  '[5]',
  '{}',
  '"5"',
  '"true"',
];

/** The issues a schema raises for a value; empty when it accepts. */
const issuesOf = (schema: z.ZodType, value: unknown) => schema.safeParse(value).error?.issues ?? [];

describe('numberInput', () => {
  const number = numberInput(z.number().optional());

  it.each(SPELLED_NUMBERS)('reads %j as %d', (text, expected) => {
    expect(number.parse(text)).toBe(expected);
  });

  it.each([...SPELL_NEITHER, 'true', 'false'])('leaves %j to the schema', (text) => {
    expect(issuesOf(number, text)).toEqual([
      {
        code: 'invalid_type',
        expected: 'number',
        path: [],
        message: 'Invalid input: expected number, received string',
      },
    ]);
  });

  it.each([null, true, false, [], [5], ['5'], {}, Number.NaN, Number.POSITIVE_INFINITY])(
    'leaves the non-string %j to the schema',
    (value) => {
      expect(issuesOf(number, value)).toHaveLength(1);
      expect(issuesOf(number, value)).toEqual(issuesOf(z.number().optional(), value));
    },
  );

  it.each(['', ' ', '\t\n'])('reads blank %j as unset, taking the default', (blank) => {
    expect(number.parse(blank)).toBeUndefined();
    expect(numberInput(z.number().int().default(10)).parse(blank)).toBe(10);
  });

  it('passes a number through, zero included', () => {
    expect(number.parse(7)).toBe(7);
    expect(number.parse(0)).toBe(0);
    expect(number.parse(undefined)).toBeUndefined();
  });

  it.each([
    ['2.5', z.number().int(), 'Invalid input: expected int, received number'],
    ['9007199254740992', z.number().int(), 'Too big: expected int to be <=9007199254740991'],
    ['0', z.number().int().positive(), 'Too small: expected number to be >0'],
    ['1001', z.number().int().max(1000), 'Too big: expected number to be <=1000'],
    ['-8001', z.number().int().min(-8000), 'Too small: expected number to be >=-8000'],
  ])('holds %j to the check its number fails', (text, schema, message) => {
    expect(issuesOf(numberInput(schema), text)).toMatchObject([{ message }]);
    expect(issuesOf(numberInput(schema), text)).toEqual(issuesOf(schema, Number(text)));
  });

  it('is a type error around a string schema, whose digits are text', () => {
    // @ts-expect-error only a schema that outputs a number is accepted
    expect(numberInput(z.string().optional()).safeParse('5').success).toBe(false);
  });

  it.each([
    ['digits', (n: number) => '1'.repeat(n)],
    ['hex digits', (n: number) => `0x${'f'.repeat(n)}`],
    ['exponent digits', (n: number) => `1e${'9'.repeat(n)}`],
    ['a fraction', (n: number) => `0.${'0'.repeat(n)}1`],
    ['edge whitespace', (n: number) => `${' '.repeat(n)}5 ${' '.repeat(n)}`],
    ['inner whitespace', (n: number) => `5${' '.repeat(n)}5`],
  ])('reads %s in linear time', cpuTest, (_name, make) => {
    expectLinearTime(make, (text) => number.safeParse(text));
  });
});

describe('booleanInput', () => {
  const boolean = booleanInput(z.boolean().optional());

  it.each(SPELLED_BOOLEANS)('reads %j as %s', (text, expected) => {
    expect(boolean.parse(text)).toBe(expected);
  });

  it.each([...SPELL_NEITHER, '1', '0', '5'])('leaves %j to the schema', (text) => {
    expect(issuesOf(boolean, text)).toEqual([
      {
        code: 'invalid_type',
        expected: 'boolean',
        path: [],
        message: 'Invalid input: expected boolean, received string',
      },
    ]);
  });

  it.each([null, 1, 0, [], [true], {}])('leaves the non-string %j to the schema', (value) => {
    expect(issuesOf(boolean, value)).toHaveLength(1);
    expect(issuesOf(boolean, value)).toEqual(issuesOf(z.boolean().optional(), value));
  });

  it.each(['', ' ', '\t\n'])('reads blank %j as unset, taking the default', (blank) => {
    expect(boolean.parse(blank)).toBeUndefined();
    expect(booleanInput(z.boolean().default(true)).parse(blank)).toBe(true);
  });

  it('passes a boolean through, false included', () => {
    expect(boolean.parse(true)).toBe(true);
    expect(boolean.parse(false)).toBe(false);
    expect(boolean.parse(undefined)).toBeUndefined();
  });

  it('is a type error around a string schema, whose "true" is text', () => {
    // @ts-expect-error only a schema that outputs a boolean is accepted
    expect(booleanInput(z.string().optional()).safeParse('true').success).toBe(false);
  });
});

describe('numberInput and booleanInput beside the framework repair', () => {
  /** A tool with each input as the server declares it and as the framework reads it unwrapped. */
  const probe = tool('spelling_probe', {
    description: 'Echoes the value of one input.',
    input: z.object({
      number: numberInput(z.number().optional()).describe('Wrapped number.'),
      bare_number: z.number().optional().describe('Unwrapped number.'),
      boolean: booleanInput(z.boolean().optional()).describe('Wrapped boolean.'),
      bare_boolean: z.boolean().optional().describe('Unwrapped boolean.'),
    }),
    output: z.object({
      value: z.union([z.number(), z.boolean()]).optional().describe('The value read.'),
    }),
    handler: (input) => ({
      value: input.number ?? input.bare_number ?? input.boolean ?? input.bare_boolean,
    }),
    format: (result) => [{ type: 'text', text: String(result.value) }],
  });

  it.each([
    ...SPELLED_NUMBERS.map(([text]) => text),
    ...SPELLED_BOOLEANS.map(([text]) => text),
    ...SPELL_NEITHER,
    '1',
  ])('reads %j as the framework reads it on an unwrapped field', async (text) => {
    for (const kind of ['number', 'boolean'] as const) {
      const wrapped = await runToolContract(probe, { [kind]: text });
      const bare = await runToolContract(probe, { [`bare_${kind}`]: text });
      expect(wrapped.isError).toBe(bare.isError);
      if (!wrapped.isError) expect(wrapped.structuredContent).toEqual(bare.structuredContent);
    }
  });
});

describe('listInput', () => {
  const ids = listInput(z.array(z.number().int().positive()).min(1).max(10), 10, artworkIdItem);
  const tags = listInput(z.array(z.string()).max(3), 3);

  it('splits a comma string, trims, and drops blanks', () => {
    expect(tags.parse(' a , b,, ,c')).toEqual(['a', 'b', 'c']);
  });

  it('accepts an array and trims and de-blanks its string elements', () => {
    expect(tags.parse([' a', '', '  ', 'b '])).toEqual(['a', 'b']);
  });

  it('drops duplicates, keeping the first occurrence', () => {
    expect(tags.parse('b,a,b,a')).toEqual(['b', 'a']);
  });

  it('dedupes after mapping, so equivalent spellings collapse', () => {
    expect(ids.parse('7,07,007')).toEqual([7]);
    expect(ids.parse(['7', 7])).toEqual([7]);
    expect(ids.parse('7,https://www.artic.edu/artworks/7/some-slug')).toEqual([7]);
  });

  it('cuts to max + 1 so an oversized list fails with one bounded issue', () => {
    const result = ids.safeParse(Array.from({ length: 500 }, (_, i) => String(i + 1)));
    expect(result.success).toBe(false);
    expect(result.error?.issues).toHaveLength(1);
    expect(result.error?.issues[0]?.code).toBe('too_big');
  });

  it('keeps a list of exactly max items valid', () => {
    expect(ids.parse(Array.from({ length: 10 }, (_, i) => i + 1))).toHaveLength(10);
  });

  it('cuts after deduplication, so duplicates do not count toward the cap', () => {
    const many = [
      ...Array.from({ length: 10 }, (_, i) => i + 1),
      ...Array.from({ length: 10 }, (_, i) => i + 1),
    ];
    expect(ids.parse(many)).toHaveLength(10);
  });

  it('an empty list fails the min constraint rather than reading as unset', () => {
    expect(ids.safeParse('').success).toBe(false);
    expect(ids.safeParse([' ', '']).success).toBe(false);
  });

  it('lets non-list input reach the schema unchanged', () => {
    expect(ids.safeParse(5).success).toBe(false);
    expect(ids.safeParse(undefined).success).toBe(false);
    expect(listInput(z.array(z.string()).optional(), 3).parse(undefined)).toBeUndefined();
  });

  it('leaves non-string elements to the schema', () => {
    expect(ids.parse([3, '4'])).toEqual([3, 4]);
    expect(ids.safeParse([null, 4]).success).toBe(false);
  });

  it('fails validation for ids that are neither numeric nor an artwork URL', () => {
    expect(ids.safeParse('abc').success).toBe(false);
    expect(ids.safeParse('12abc').success).toBe(false);
    expect(ids.safeParse('-5').success).toBe(false);
    expect(ids.safeParse('0').success).toBe(false);
  });
});

describe('idListInput', () => {
  const ids = idListInput(z.array(z.number().int().positive()).min(1).max(1000), artworkIdItem);
  it('normalizes numeric and URL forms and deduplicates in first-occurrence order', () => {
    expect(ids.parse([' 7 ', '007', '', 8, 'https://www.artic.edu/artworks/7/a', '9'])).toEqual([
      7, 8, 9,
    ]);
  });
  it('validates every remaining ID, including the deferred tail', () => {
    expect(ids.safeParse([...Array.from({ length: 999 }, (_, i) => i + 1), 'bad']).success).toBe(
      false,
    );
  });
  it('accepts the raw ceilings and rejects duplicate-heavy input above them', () => {
    expect(ids.parse(Array(1000).fill('7'))).toEqual([7]);
    expect(ids.parse(`7${' '.repeat(99999)}`)).toEqual([7]);
    expect(ids.safeParse(Array(1001).fill('7')).success).toBe(false);
    expect(ids.safeParse(['7', ...Array(1000).fill('')]).success).toBe(false);
    expect(ids.safeParse(`7${' '.repeat(100000)}`).success).toBe(false);
  });
  it.each([
    ['numeric text', (size: number) => '9'.repeat(size)],
    ['comma blanks', (size: number) => ','.repeat(size)],
    ['URL suffix', (size: number) => `https://www.artic.edu/artworks/7/${'x'.repeat(size - 31)}`],
  ])('bounds caller-input CPU over 64x scale for %s', cpuTest, (_name, make) => {
    const sizes = [5000, 20000, 80000, 320000];
    const times = sizes.map((size) => {
      const value = make(size);
      ids.safeParse(value);
      return Math.min(
        ...Array.from({ length: 5 }, () => {
          const start = process.threadCpuUsage();
          for (let i = 0; i < 50; i++) ids.safeParse(value);
          const elapsed = process.threadCpuUsage(start);
          return (elapsed.user + elapsed.system) / 1000;
        }),
      );
    });
    expect(Math.max(...times)).toBeLessThan(1000);
    expect((times.at(-1) ?? 0) / (times[0] ?? 1)).toBeLessThan(256);
  });
});

describe('artworkIdItem', () => {
  it.each([
    ['27992', 27992],
    ['007', 7],
    ['https://www.artic.edu/artworks/27992', 27992],
    ['https://www.artic.edu/artworks/27992/a-sunday-on-la-grande-jatte', 27992],
    ['http://artic.edu/artworks/27992/slug?x=1#frag', 27992],
    ['HTTPS://WWW.ARTIC.EDU/artworks/5', 5],
  ])('maps %s to %s', (input, expected) => {
    expect(artworkIdItem(input)).toBe(expected);
  });

  it.each([
    'https://www.artic.edu/artists/27992',
    'https://example.com/artworks/27992',
    'https://www.artic.edu/artworks/',
    'https://www.artic.edu/artworks/abc',
    'https://www.artic.edu.evil.test/artworks/5',
    '1.5',
    '',
  ])('passes %j through to fail validation', (input) => {
    expect(artworkIdItem(input)).toBe(input);
  });
});

describe('numericIdItem', () => {
  it('maps digit strings to numbers and leaves the rest', () => {
    expect(numericIdItem('42')).toBe(42);
    expect(numericIdItem('42x')).toBe('42x');
    expect(numericIdItem('-1')).toBe('-1');
  });
});

describe('vocabularyInput', () => {
  const field = vocabularyInput(20);

  it.each([
    ['pc-10', 'PC-10'],
    ['PC-10', 'PC-10'],
    ['Pc-10', 'PC-10'],
    ['tm-123', 'TM-123'],
    ['  tm-123  ', 'TM-123'],
  ])('upper-cases the id prefix: %j -> %j', (input, expected) => {
    expect(field.parse(input)).toBe(expected);
  });

  it.each(['pc-', 'pc-10x', 'tm10', 'pcx-10', 'Prints and Drawings', 'xtm-5'])(
    'leaves %j alone',
    (input) => {
      expect(field.parse(input)).toBe(input);
    },
  );

  it('trims titles', () => {
    expect(field.parse('  Prints  ')).toBe('Prints');
    expect(field.parse('prints \n\u00a0  and\t drawings')).toBe('prints and drawings');
  });

  it('keeps a composed (NFC) accented title as written', () => {
    expect(field.parse(NFC_TITLE)).toBe('wiener werkstätte');
    expect(field.parse(` ${NFC_TITLE.toUpperCase()} `)).toBe('WIENER WERKSTÄTTE');
  });

  it('composes a decomposed (NFD) title to NFC, the form every stored title takes', () => {
    expect(NFD_TITLE).toBe(`wiener werksta${chars(0x308)}tte`);
    expect(field.parse(NFD_TITLE)).toBe(NFC_TITLE);
    expect(field.parse(` ${NFD_TITLE.toUpperCase()} `)).toBe('WIENER WERKSTÄTTE');
  });

  it('counts the max length on the composed form', () => {
    const atMax = 'ä'.repeat(20);
    expect(field.parse(atMax.normalize('NFD'))).toBe(atMax);
    expect(field.safeParse(`${atMax}x`.normalize('NFD')).success).toBe(false);
  });

  it('reads blank as unset and absent as unset', () => {
    expect(field.parse('')).toBeUndefined();
    expect(field.parse('   ')).toBeUndefined();
    expect(field.parse(undefined)).toBeUndefined();
  });

  it('enforces the max length after trimming', () => {
    expect(field.safeParse('x'.repeat(20)).success).toBe(true);
    expect(field.safeParse(`  ${'x'.repeat(20)}  `).success).toBe(true);
    expect(field.safeParse('x'.repeat(21)).success).toBe(false);
  });

  it('rejects non-string input', () => {
    expect(field.safeParse(5).success).toBe(false);
  });
});

describe('galleryInput', () => {
  const field = galleryInput(30);

  it.each([
    ['240', 'Gallery 240'],
    ['211a', 'Gallery 211a'],
    ['211A', 'Gallery 211A'],
    [' 7 ', 'Gallery 7'],
  ])('expands a bare number: %j -> %j', (input, expected) => {
    expect(field.parse(input)).toBe(expected);
  });

  it.each(['Gallery 240', 'gallery 240', '2a3', '12ab', 'Ryerson Library', 'Café Gallery'])(
    'leaves %j alone',
    (input) => {
      expect(field.parse(input)).toBe(input);
    },
  );

  it('reads blank as unset', () => {
    expect(field.parse('')).toBeUndefined();
    expect(field.parse('  ')).toBeUndefined();
  });

  it('composes a decomposed (NFD) title to NFC', () => {
    expect(field.parse(' Café Gallery '.normalize('NFD'))).toBe('Café Gallery');
  });

  it('enforces the max length on the expanded value', () => {
    expect(field.parse('Gallery\t\u00a0 240')).toBe('Gallery 240');
    expect(galleryInput(13).safeParse('12345').success).toBe(true);
    expect(galleryInput(13).safeParse('123456').success).toBe(false);
  });
});

describe('upstream value normalizers', () => {
  it('nonEmpty maps empty and whitespace-only strings and non-strings to absent', () => {
    expect(nonEmpty('')).toBeUndefined();
    expect(nonEmpty('  \n')).toBeUndefined();
    expect(nonEmpty(null)).toBeUndefined();
    expect(nonEmpty(undefined)).toBeUndefined();
    expect(nonEmpty(5)).toBeUndefined();
    expect(nonEmpty(' kept as received ')).toBe(' kept as received ');
  });

  it('htmlField converts markup and is absent when nothing remains', () => {
    expect(htmlField('<p>Hello <em>there</em></p>')).toBe('Hello there');
    expect(htmlField('<p></p>')).toBeUndefined();
    expect(htmlField('<br/>')).toBeUndefined();
    expect(htmlField('&nbsp;')).toBeUndefined();
    expect(htmlField('')).toBeUndefined();
    expect(htmlField(null)).toBeUndefined();
  });

  it('htmlField folds single source line breaks by default', () => {
    expect(htmlField('Signed lower right\nDated 1974')).toBe('Signed lower right Dated 1974');
  });

  it('htmlField keeps single source line breaks when asked, converting markup between them', () => {
    expect(
      htmlField('Signed lower right: Ivan Albright\n<p>\nDated lower left: 1974', 'keep'),
    ).toBe('Signed lower right: Ivan Albright\n\nDated lower left: 1974');
    expect(htmlField('Inscribed: A\n<br>\nInscribed: B\n<br>\nInscribed: C', 'keep')).toBe(
      'Inscribed: A\n\nInscribed: B\n\nInscribed: C',
    );
    expect(htmlField('Signed lower right\nDated 1974', 'keep')).toBe(
      'Signed lower right\nDated 1974',
    );
    expect(htmlField('<p>&nbsp;\n</p>', 'keep')).toBeUndefined();
  });

  it('stringList keeps non-empty strings and tolerates absent or null', () => {
    expect(stringList(['a', '', '  ', 'b', 3, null])).toEqual(['a', 'b']);
    expect(stringList(null)).toEqual([]);
    expect(stringList(undefined)).toEqual([]);
    expect(stringList('a')).toEqual([]);
  });

  it('integerList keeps integers only', () => {
    expect(integerList([1, 2.5, '3', null, Number.NaN, -4, 0])).toEqual([1, -4, 0]);
    expect(integerList(null)).toEqual([]);
    expect(integerList({})).toEqual([]);
  });

  it('finiteNumber rejects NaN, infinities, and non-numbers', () => {
    expect(finiteNumber(0)).toBe(0);
    expect(finiteNumber(-1.5)).toBe(-1.5);
    expect(finiteNumber(Number.NaN)).toBeUndefined();
    expect(finiteNumber(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(finiteNumber('5')).toBeUndefined();
    expect(finiteNumber(null)).toBeUndefined();
  });

  it('definedOnly drops undefined and keeps every other falsy value', () => {
    const out = definedOnly({ a: undefined, b: null, c: 0, d: '', e: false, f: 'x' });
    expect(out).toEqual({ b: null, c: 0, d: '', e: false, f: 'x' });
    expect(Object.keys(out)).not.toContain('a');
  });
});

describe('plausibleYear', () => {
  it.each([
    [-8000, -8000],
    [-7999, -7999],
    [0, 0],
    [1890, 1890],
    [2100, 2100],
  ])('keeps %s', (input, expected) => {
    expect(plausibleYear(input)).toBe(expected);
  });

  it.each([
    -8001,
    2101,
    -1_824_528_578,
    5_000_001,
    1_486_490,
    1.5,
    Number.NaN,
    '1890',
    null,
    undefined,
  ])('treats %s as absent', (input) => {
    expect(plausibleYear(input)).toBeUndefined();
  });
});

describe('htmlToText', () => {
  it('keeps inline nesting, numeric entities, and encoded markup as data', () => {
    expect(htmlToText('<p><em>A <strong>book</strong></em> &#201; &amp;lt;b&amp;gt;</p>')).toBe(
      'A book É &lt;b&gt;',
    );
  });

  it('preserves exact case of supported Latin entities and leaves arbitrary case unknown', () => {
    expect(
      htmlToText('&Eacute;cole &Aacute;ngel &Oslash; &eacute; &aacute; &oslash; &EaCuTe; &AMP;'),
    ).toBe('École Ángel Ø é á ø &EaCuTe; &');
  });

  it('separates table cells and rows through nested inline formatting', () => {
    expect(
      htmlToText(
        '<table><tr><th><em>Year</em></th><th>Owner</th></tr><tr><td>1890</td><td><span><b>Durand-Ruel</b></span></td></tr></table>',
      ),
    ).toBe('Year Owner\n1890 Durand-Ruel');
  });

  it('preserves paragraphs in plain and mixed HTML histories', () => {
    expect(htmlToText('First\r\n\r\nSecond\n\n<p>Third.</p><p>Fourth.</p>')).toBe(
      'First\n\nSecond\n\nThird.\n\nFourth.',
    );
  });

  it('keeps safe citation destinations as text, entity-decoded once', () => {
    expect(
      htmlToText(
        '<a class="x" href="https://x.test/?a=1&amp;b=&amp;lt;">A <em>source</em></a>; <a href=http://x.test/b>B</a>',
      ),
    ).toBe('A source (https://x.test/?a=1&b=&lt;); B (http://x.test/b)');
  });

  it('keeps citations in both directions of nested paragraph/table wrappers', () => {
    expect(htmlToText('<p><a href="https://x.test/a"><em>Book</em></a></p><p>Next</p>')).toBe(
      'Book (https://x.test/a)\n\nNext',
    );
    expect(htmlToText('<a href="https://x.test/a"><p>Book</p><p>Next</p></a>')).toBe(
      'Book\n\nNext\n\n(https://x.test/a)',
    );
    expect(
      htmlToText(
        '<table><tr><td><a href="https://x.test/a">Book</a></td><td>Year</td></tr></table>',
      ),
    ).toBe('Book (https://x.test/a) Year');
    expect(
      htmlToText(
        '<a href="https://x.test/a"><table><tr><td>Book</td><td>Year</td></tr></table></a>',
      ),
    ).toBe('Book Year\n(https://x.test/a)');
    expect(
      htmlToText(
        '<a href="https://x.test/outer">Outer <a href="https://x.test/inner">Inner</a> end</a>',
      ),
    ).toBe('Outer Inner (https://x.test/inner) end (https://x.test/outer)');
  });

  it('keeps visible text but no URL for unclosed or malformed anchor attributes', () => {
    expect(htmlToText('<a href="https://x.test">Visible <b>nested</b>')).toBe('Visible nested');
    expect(htmlToText('<a href="https://x.test>Visible</a>')).toBe('Visible');
    expect(
      htmlToText(
        "<a title=\"href='javascript:bad'\" HREF='https://x.test/?a=1&amp;b=2'>Visible</a>",
      ),
    ).toBe('Visible (https://x.test/?a=1&b=2)');
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,x',
    '//x.test/a',
    'relative',
    'https://',
    'https:x',
    'https://x.test/&#10;evil',
    'https://x.test/with space',
  ])('drops unsafe or malformed citation %s but keeps visible text', (href) => {
    expect(htmlToText(`<a href="${href}"><b>Visible</b></a>`)).toBe('Visible');
  });
  it.each([0x1, 0x7f, 0x9f, 0x202e, 0x200b, 0xe0041])(
    'drops citation destinations carrying control or invisible character code %i',
    (codePoint) => {
      for (const value of [chars(codePoint), `&#x${codePoint.toString(16)};`]) {
        expect(htmlToText(`<a href="https://x.test/${value}path">Visible</a>`)).toBe('Visible');
      }
    },
  );

  it.each([
    ['/relative', 'https://www.artic.edu/relative'],
    ['/artists/36022', 'https://www.artic.edu/artists/36022'],
    [
      '/exhibitions/2722/hairy-who-19661969',
      'https://www.artic.edu/exhibitions/2722/hairy-who-19661969',
    ],
    ['/search?q=a&amp;amp;b&amp;page=2#top', 'https://www.artic.edu/search?q=a&amp;b&page=2#top'],
    ['&#47;artists&#x2F;36022', 'https://www.artic.edu/artists/36022'],
    ['/café', 'https://www.artic.edu/café'],
    ['/a//b', 'https://www.artic.edu/a//b'],
    ['/', 'https://www.artic.edu/'],
    // Read as a host or a user name anywhere but after the fixed origin.
    ['/@x.test/a', 'https://www.artic.edu/@x.test/a'],
    ['/:80@x.test/a', 'https://www.artic.edu/:80@x.test/a'],
    ['/.x.test/a', 'https://www.artic.edu/.x.test/a'],
    ['/..//x.test/a', 'https://www.artic.edu/..//x.test/a'],
    ['/%5Cx.test/a', 'https://www.artic.edu/%5Cx.test/a'],
    ['/%2F%2Fx.test/a', 'https://www.artic.edu/%2F%2Fx.test/a'],
    ['/https://x.test/a', 'https://www.artic.edu/https://x.test/a'],
  ])('resolves the anchor path %s on the museum site', (href, url) => {
    expect(htmlToText(`<a href="${href}"><b>Visible</b></a>`)).toBe(`Visible (${url})`);
    expect(new URL(url).host).toBe('www.artic.edu');
    expect(new URL(url).username).toBe('');
  });

  it('resolves an unquoted or single-quoted anchor path beside an absolute link', () => {
    expect(
      htmlToText(
        `<a href=/artists/1>One</a>, <a class='x' HREF='/artists/2' target="_blank">Two</a>, <a href="https://x.test/3">Three</a>`,
      ),
    ).toBe(
      'One (https://www.artic.edu/artists/1), Two (https://www.artic.edu/artists/2), Three (https://x.test/3)',
    );
  });

  it.each([
    ['a scheme-relative URL', '//x.test/a'],
    ['a scheme-relative URL on the museum host', '//www.artic.edu/artists/1'],
    ['three slashes', '///x.test/a'],
    ['an entity slash ahead of a slash', '&#47;/x.test/a'],
    ['a slash ahead of an entity slash', '/&#47;x.test/a'],
    ['two hex entity slashes', '&#x2f;&#x2F;x.test/a'],
    ['a slash and a backslash', '/\\x.test/a'],
    ['a backslash and a slash', '\\/x.test/a'],
    ['a slash and an entity backslash', '/&#92;x.test/a'],
    ['a backslash later in the path', '/a\\b'],
    ['a tab after the slash', '/\t/x.test/a'],
    ['an entity tab after the slash', '/&#9;/x.test/a'],
    ['a line break after the slash', '/\n/x.test/a'],
    ['an entity line break after the slash', '/&#10;/x.test/a'],
    ['an entity carriage return after the slash', '/&#13;/x.test/a'],
    ['a no-break space', '/a&#160;b'],
    ['a space', '/with space'],
    ['a leading space', ' /artists/1'],
    ['a single quote', "/a'b"],
    ['an entity double quote', '/a&quot;b'],
    ['encoded angle brackets', '/a&lt;b&gt;'],
    ['a bidi control', '/a&#x202e;b'],
    ['a zero-width space', '/a&#x200b;b'],
    ['a C1 control', '/a&#x9f;b'],
    ['a tag character', '/a&#xe0041;b'],
    ['no leading slash', 'artists/1'],
    ['a bare host', 'www.artic.edu/artists/1'],
    ['a dot segment', './artists/1'],
    ['a parent segment', '../artists/1'],
    ['a fragment', '#bio'],
    ['a query', '?page=2'],
    ['a mailto link', 'mailto:a@x.test'],
    ['a javascript link', 'javascript:/artists/1'],
    ['a mixed-case javascript link', 'JavaScript:alert(1)'],
    ['a data link', 'data:text/html,/artists/1'],
    ['another scheme', 'ftp://x.test/a'],
    ['an empty href', ''],
  ])('drops an anchor href that is %s but keeps its text', (_name, href) => {
    expect(htmlToText(`<a href="${href}"><b>Visible</b></a>`)).toBe('Visible');
  });

  it.each([
    ['another attribute', '<a data-href="/artists/1">Visible</a>'],
    ['a closing anchor', '<a>Visible</a href="/artists/1">'],
    ['an image', 'Visible<img src="/iiif/2/x">'],
    ['a tag that is not an anchor', '<area href="/artists/1"><link href="/artists/2">Visible'],
    ['a literal span with an empty host', 'Visible <a:///artists/1>'],
    ['a literal path span', 'Visible </artists/1>'],
  ])('resolves no path from %s', (_name, html) => {
    expect(htmlToText(html)).toBe('Visible');
  });

  it('keeps an angle-bracket URL as a citation in place of the span', () => {
    expect(
      htmlToText(
        'Gothic Ivories Project, The Courtauld Institute of Arts <http://gothicivories.courtauld.ac.uk/>',
      ),
    ).toBe(
      'Gothic Ivories Project, The Courtauld Institute of Arts (http://gothicivories.courtauld.ac.uk/)',
    );
    expect(htmlToText('<p>See <HTTPS://X.TEST/a>.</p><p>Next</p>')).toBe(
      'See (HTTPS://X.TEST/a).\n\nNext',
    );
  });

  it('decodes entities in an angle-bracket URL once', () => {
    expect(htmlToText('<https://example.org/a?b=1&amp;c=2>')).toBe(
      '(https://example.org/a?b=1&c=2)',
    );
    expect(htmlToText('<https://example.org/a?b=1&amp;amp;c=2>')).toBe(
      '(https://example.org/a?b=1&amp;c=2)',
    );
  });

  it.each([
    '<javascript:alert(1)>',
    '<javascript://x.test/%0Aalert(1)>',
    '<data://text/html,x>',
    '<ftp://x.test/a>',
    '<http://>',
    '<https://x.test/with space>',
    '<https://x.test/&#10;evil>',
    '<https://x.test/&lt;b&gt;>',
    '<https://x.test/&#x202e;path>',
  ])('leaves no URL for the angle-bracket span %s', (span) => {
    expect(htmlToText(`Before ${span} after`)).toBe('Before after');
  });

  it('still reads tags with attributes, namespaced tags, comments, and a bare less-than as before', () => {
    expect(
      htmlToText(
        '<p class="x">One<o:p></o:p></p><a href="https://x.test/a">Two</a><!-- <http://x.test/c> --> a < b',
      ),
    ).toBe('One\n\nTwo (https://x.test/a) a < b');
  });

  it('turns paragraph closers into one blank line and trims', () => {
    expect(htmlToText('<p>First.</p><p>Second.</p>')).toBe('First.\n\nSecond.');
  });

  it.each(['<br>', '<br/>', '<br />', '<BR>', '<Br/>'])('turns %s into a line break', (tag) => {
    expect(htmlToText(`a${tag}b`)).toBe('a\nb');
  });

  it('removes other tags, attributes included', () => {
    expect(
      htmlToText(
        '<a href="https://x.test/?q=1&amp;r=2" class="y">link</a> <em>and</em> <i>more</i>',
      ),
    ).toBe('link (https://x.test/?q=1&r=2) and more');
  });

  it('treats source line breaks as whitespace', () => {
    expect(htmlToText('one\ntwo\r\nthree\rfour')).toBe('one two three four');
    expect(htmlToText('<p>one\n   two</p>')).toBe('one two');
  });

  it('keeps each single source line break as a newline in keep mode', () => {
    expect(htmlToText('one\ntwo\r\nthree\rfour', 'keep')).toBe('one\ntwo\nthree\nfour');
    expect(htmlToText('<p>one  \n   two</p>', 'keep')).toBe('one\ntwo');
    expect(htmlToText('one\n\ntwo\r\n\r\n\r\nthree', 'keep')).toBe('one\n\ntwo\n\nthree');
    expect(htmlToText('one\n<br>\ntwo', 'keep')).toBe('one\n\ntwo');
  });

  it('reads a line break inside a tag as part of the tag in keep mode', () => {
    expect(htmlToText('<a\nhref="https://x.test/a">Source</a>\n<em\n>Next</em>', 'keep')).toBe(
      'Source (https://x.test/a)\nNext',
    );
  });

  it('collapses runs of blank lines to one and runs of spaces to one', () => {
    expect(htmlToText('<p>a</p><p></p><p></p><p>b</p>')).toBe('a\n\nb');
    expect(htmlToText('a<br><br><br><br>b')).toBe('a\n\nb');
    expect(htmlToText('a   \t b')).toBe('a b');
  });

  it('breaks list items onto their own lines', () => {
    expect(htmlToText('<ul><li>one</li><li>two</li></ul>')).toBe('one\n\ntwo');
  });

  it('strips comments', () => {
    expect(htmlToText('a<!-- hidden <b>note</b> -->b')).toBe('ab');
  });

  it('decodes named, decimal, and hex entities', () => {
    expect(htmlToText('&quot;Hi&quot; &amp; &lt;bye&gt; &mdash; &eacute;&#233;&#xe9; &copy;')).toBe(
      '"Hi" & <bye> — ééé ©',
    );
  });

  it('decodes a non-breaking space to a plain space', () => {
    expect(htmlToText('a&nbsp;b')).toBe('a b');
    expect(htmlToText('a  b')).toBe('a b');
  });

  it('leaves unknown, malformed, and out-of-range entities as written', () => {
    expect(htmlToText('&notanentity; &#0; &#x110000; &amp')).toBe(
      '&notanentity; &#0; &#x110000; &amp',
    );
  });

  it('decodes once, never twice', () => {
    expect(htmlToText('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;');
  });

  it('keeps decoded angle brackets as text rather than treating them as tags', () => {
    expect(htmlToText('&lt;b&gt;bold&lt;/b&gt;')).toBe('<b>bold</b>');
  });

  it('leaves a bare less-than that does not open a tag', () => {
    expect(htmlToText('5 < 7 and x<3')).toBe('5 < 7 and x<3');
  });

  it('returns an empty string for markup with no text', () => {
    expect(htmlToText('<p> </p><br>')).toBe('');
    expect(htmlToText('')).toBe('');
  });

  it('drops an unclosed comment through the end of the text', () => {
    expect(htmlToText('a<!-- never closed <b>x</b>')).toBe('a');
  });

  it('leaves entity names that are Object members as written', () => {
    expect(htmlToText('&constructor; &toString; &valueOf; &hasOwnProperty;')).toBe(
      '&constructor; &toString; &valueOf; &hasOwnProperty;',
    );
  });

  it('keeps whitespace with no line break in it for the inline collapse', () => {
    expect(htmlToText(`a${chars(0x3000)}b`)).toBe(`a${chars(0x3000)}b`);
    expect(htmlToText(`a${chars(0x3000)}\n${chars(0x3000)}b`)).toBe('a b');
  });

  /**
   * Linear time, measured in thread CPU rather than wall-clock time so test
   * files running beside it cannot fail it: the fastest of several conversions
   * at 1 MiB stays under an absolute bound, and its ratio to the fastest at
   * 256 KiB stays below 10x, under quadratic (16x). Linear is 4x, but V8's
   * global replace grows faster once a pattern matches hundreds of thousands
   * of times, and the mixed-whitespace case measures 6x to 7.5x on Node.
   */
  describe('time on unterminated markup', () => {
    const MIB = 1024 * 1024;
    const SAMPLES = 5;

    it.each([
      ['a whitespace run with no line break', (size: number) => `a${' '.repeat(size)}b`],
      [
        'mixed spaces, tabs, and no-break spaces',
        (size: number) => `a${' \t \u000b'.repeat(size / 4)}b`,
      ],
      ['repeated list-tag openings', (size: number) => '<li'.repeat(size / 3)],
      ['repeated comment openings', (size: number) => '<!--'.repeat(size / 4)],
      ['repeated tag openings', (size: number) => '<a '.repeat(size / 3)],
      ['a line-break tag followed by spaces', (size: number) => `<br${' '.repeat(size)}`],
      ['an entity name with no semicolon', (size: number) => `&${'a'.repeat(size)}`],
    ])('converts %s in linear time', cpuTest, (_name, make) => {
      const small = make(MIB / 4);
      const large = make(MIB);
      htmlToText(small);
      htmlToText(large);
      let smallMs = Number.POSITIVE_INFINITY;
      let largeMs = Number.POSITIVE_INFINITY;
      for (let sample = 0; sample < SAMPLES; sample++) {
        smallMs = Math.min(
          smallMs,
          cpuMs(() => htmlToText(small)),
        );
        largeMs = Math.min(
          largeMs,
          cpuMs(() => htmlToText(large)),
        );
      }
      expect(largeMs).toBeLessThan(1000);
      expect(largeMs / smallMs).toBeLessThan(10);
    });

    it.each([
      [
        'nested anchors',
        (size: number) =>
          `${'<a href="https://x.test">'.repeat(size / 24)}label${'</a>'.repeat(size / 24)}`,
      ],
      [
        'unterminated href quote',
        (size: number) => `<a href="${' href='.repeat(size / 6)}>label</a>`,
      ],
      ['repeated unclosed anchors', (size: number) => '<a href="'.repeat(size / 9)],
      [
        'long attribute names',
        (size: number) => `<a ${'x'.repeat(size)} href="https://x.test">label</a>`,
      ],
      [
        'nested table markup',
        (size: number) => '<tr><td><b>x</b></td><td>y</td></tr>'.repeat(size / 35),
      ],
    ])('bounds citation/table scanner CPU over 64x scale: %s', cpuTest, (_name, make) => {
      const small = make(MIB / 64);
      const large = make(MIB);
      htmlToText(small);
      htmlToText(large);
      const fastest = (text: string) =>
        Math.min(...Array.from({ length: SAMPLES }, () => cpuMs(() => htmlToText(text))));
      const smallMs = fastest(small);
      const largeMs = fastest(large);
      expect(largeMs).toBeLessThan(1000);
      expect(largeMs / smallMs).toBeLessThan(256);
    });
  });

  /** Linear-time bounds from `expectLinearTime`, at doubling sizes. */
  it.each([
    ['path anchors throughout', (n: number) => '<a href="/artists/36022">x</a>'.repeat(n / 30)],
    [
      'nested path anchors',
      (n: number) =>
        `${'<a href="/artists/1">'.repeat(n / 21)}label${'</a>'.repeat(Math.floor(n / 21))}`,
    ],
    ['a path the length of the text', (n: number) => `<a href="/${'a'.repeat(n)}">x</a>`],
    ['a slash run the length of the text', (n: number) => `<a href="${'/'.repeat(n)}">x</a>`],
    ['a path of entity slashes', (n: number) => `<a href="/${'&#47;'.repeat(n / 5)}">x</a>`],
    ['a path of parent segments', (n: number) => `<a href="/${'../'.repeat(n / 3)}">x</a>`],
    ['a path ending in an unsafe character', (n: number) => `<a href="/${'a'.repeat(n)}\\">x</a>`],
  ])('converts %s in linear time', cpuTest, (_name, make) => {
    expectLinearTime(make, htmlToText);
  });

  /** Linear-time bounds from `expectLinearTime`, at doubling sizes. */
  describe('time on angle-bracket URL spans and line breaks', () => {
    const repeatTo = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));

    describe.each(['fold', 'keep'] as const)('with source line breaks in %s mode', (mode) => {
      it.each([
        ['long unclosed <http: runs', (n: number) => repeatTo('<http:', n)],
        [
          'unclosed <http:// runs ending in a break',
          (n: number) => `${repeatTo('<http://x ', n)}\ny`,
        ],
        ['unclosed <http:// runs between breaks', (n: number) => repeatTo('<http:// \r\n', n)],
        ['nested openers before a span', (n: number) => `${repeatTo('<http', n)}://x.test/>`],
        ['closed spans throughout', (n: number) => repeatTo('<https://x.test/?a=1&amp;b=2> ', n)],
        ['one span the length of the text', (n: number) => `<http://x.test/${'a'.repeat(n)}>`],
        // Every other shape is Latin-1; this one runs the patterns' two-byte (UTF-16) form.
        ['UTF-16 closed spans throughout', (n: number) => repeatTo('<https://x.test/’> “q” ', n)],
        ['one long line ending in a break', (n: number) => `${repeatTo('§1 x', n)}\ny`],
        ['breaks throughout', (n: number) => repeatTo('  \r\n', n)],
      ])('converts %s in linear time', cpuTest, (_name, make) => {
        expectLinearTime(make, (text) => htmlToText(text, mode));
      });
    });
  });
});

describe('inlineSafe', () => {
  it('keeps emphasis, code, entities, and punctuation visible without activating markup', () => {
    const value = 'A*p* `code` ~text~ _value_ | &copy; [x](https://x.test) <b>bold</b>';
    expect(markdownText(inlineSafe(value))).toBe(value);
    expect(markdownHtml(inlineSafe(value))).not.toMatch(/<(?:em|strong|code|a|b)\b/);
    expect(markdownText(quoteBlock(value))).toBe(value);
  });
  it.each([
    ['LF', '\n'],
    ['CR', '\r'],
    ['CRLF', '\r\n'],
    ['NEL', chars(0x85)],
    ['LINE SEPARATOR', chars(0x2028)],
    ['PARAGRAPH SEPARATOR', chars(0x2029)],
  ])('reads %s as a line break its list item keeps', (_name, brk) => {
    const out = inlineSafe(`Title${brk}continued`);
    expect(out).toBe('Title\\\ncontinued');
    expect(markdownBlocks(`- **Medium:** ${out}`)).toEqual([
      bulletItem('Medium: Title\ncontinued'),
    ]);
  });

  it('reads CRLF as one line break, and keeps an empty line between two', () => {
    expect(inlineSafe('a\r\nb')).toBe('a\\\nb');
    expect(inlineSafe('a\n\nb')).toBe('a\\\n\\\nb');
    expect(inlineSafe('a\r\n\r\nb')).toBe('a\\\n\\\nb');
    expect(markdownBlocks(`- ${inlineSafe('a\r\n\r\nb')}`)).toEqual([bulletItem('a\n\nb')]);
  });

  it('keeps continuation lines that look like block markers as text inside the list item', () => {
    const value = [
      'Safe title',
      '# Injected heading',
      '###### Six',
      '#',
      '- item',
      '-',
      '+ plus',
      '* star',
      '1. ordered',
      '1) ordered',
      '1.',
      '> quote',
      '```',
      '~~~ js',
      '<div>html</div>',
      '<!-- note -->',
      '---',
      '***',
      '___',
      '===',
      '| a | b |',
      ':-:',
      '    indented code',
      '\tTabbed',
      '[ref]: https://x.test',
      'text #',
    ].join('\r\n');
    const lines = asLines(value);
    expect(markdownBlocks(`- **Dimensions:** ${inlineSafe(value)}\n- **Next:** x`)).toEqual([
      bulletItem(`Dimensions: ${lines}`),
      bulletItem('Next: x'),
    ]);
    expect(
      markdownBlocks(
        `- **Sample works:**\n  - Study, ${inlineSafe(value)} (id 7)\n  - Next (id 8)`,
      ),
    ).toEqual([
      bulletItem('Sample works:'),
      bulletItem(`Study, ${lines} (id 7)`, 2),
      bulletItem('Next (id 8)', 2),
    ]);
  });

  /** Every list-item shape a `format()` gives an `inlineSafe` value, with the blocks its lines read back as. */
  const SLOTS: [string, (value: string) => string, (lines: string) => MarkdownBlock[]][] = [
    [
      'after a bold label, before authored text',
      (value) => `- **Artist:** ${value} · artist_id 1`,
      (lines) => [bulletItem(`Artist: ${lines} · artist_id 1`)],
    ],
    [
      'last in a bold-label run',
      (value) => `- **Public domain:** yes · **Gallery:** ${value}`,
      (lines) => [bulletItem(`Public domain: yes · Gallery: ${lines}`)],
    ],
    [
      'joined with another value',
      (value) => `- **Subjects:** ${value}; ${value}`,
      (lines) => [bulletItem(`Subjects: ${lines}; ${lines}`)],
    ],
    [
      'in a nested list item',
      (value) => `- **Sample works:**\n  - Study, ${value} (id 7)\n  - Next (id 8)`,
      (lines) => [
        bulletItem('Sample works:'),
        bulletItem(`Study, ${lines} (id 7)`, 2),
        bulletItem('Next (id 8)', 2),
      ],
    ],
    [
      'as a bare list item',
      (value) => `- ${value} (2 artworks)`,
      (lines) => [bulletItem(`${lines} (2 artworks)`)],
    ],
  ];

  const VALUES: [string, string][] = [
    ...Object.entries(MULTI_LINE_VALUES),
    ['a value ending in a break', 'Line one\n'],
    ['a value starting with a break', '\nLine two'],
    ['edge spaces on every line', '  lead  \r\n  trail  '],
  ];

  describe.each(SLOTS)('%s', (_slot, render, blocks) => {
    it.each(VALUES)('reads every line of %s back inside its item', (_field, value) => {
      const source = `${render(inlineSafe(value))}\n- **Next:** x\n\n**After:** y`;
      expect(markdownBlocks(source)).toEqual([
        ...blocks(asLines(value)),
        bulletItem('Next: x'),
        { containers: [], type: 'paragraph', text: 'After: y' },
      ]);
    });
  });

  it.each([
    ['edge spaces', '  lead and trail  '],
    ['entity-shaped text', '&amp; &copy; &#38;'],
    ['two spaces before a CRLF', 'a  \r\nb'],
  ])('reads %s back on one line in a heading and line by line in a list item', (_name, value) => {
    const source = `## ${inlineSafe(inlineText(value))} (id 1)\n- **Medium:** ${inlineSafe(value)}\n- **Next:** x`;
    expect(markdownBlocks(source)).toEqual([
      { containers: [], type: 'heading', text: `${value.replace('\r\n', ' ')} (id 1)` },
      bulletItem(`Medium: ${asLines(value)}`),
      bulletItem('Next: x'),
    ]);
  });

  it('backslash-escapes brackets and angle brackets', () => {
    expect(inlineSafe('[link](https://x.test) <script>')).toBe(
      '\\[link\\](https://x.test) \\<script>',
    );
  });

  it('strips C0 controls other than tab', () => {
    expect(inlineSafe(`a${chars(0)}b${chars(7)}c${chars(0x1b)}d${chars(0xb)}e${chars(0xc)}f`)).toBe(
      'abcdef',
    );
    expect(inlineSafe('a\tb')).toBe('a\tb');
  });

  it('strips DEL and C1 controls', () => {
    expect(inlineSafe(`a${chars(0x7f)}b${chars(0x80)}c${chars(0x9f)}d`)).toBe('abcd');
  });

  it.each([
    0x61c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
  ])('strips bidi control U+%s', (codePoint) => {
    expect(inlineSafe(`a${chars(codePoint)}b`)).toBe('ab');
  });

  it('keeps ordinary unicode, including accents and emoji', () => {
    expect(inlineSafe('Café 漢字 \u{1f3a8}')).toBe('Café 漢字 \u{1f3a8}');
  });

  it('leaves safe text unchanged', () => {
    expect(inlineSafe('Plain title, 1890 (oil)')).toBe('Plain title, 1890 (oil)');
    expect(inlineSafe('')).toBe('');
  });

  it('doubles a backslash run in front of an escaped character, so the escape holds', () => {
    expect(inlineSafe('\\[x](https://x.test)')).toBe('\\\\\\[x\\](https://x.test)');
    expect(inlineSafe('\\\\<b>')).toBe('\\\\\\\\\\<b>');
    expect(inlineSafe('C:\\path and a\\b')).toBe('C:\\path and a\\b');
  });

  it('renders angle brackets that entity decoding produced as text', () => {
    expect(inlineSafe(htmlToText('&lt;img src=x onerror=alert(1)&gt;'))).toBe(
      '\\<img src=x onerror=alert(1)>',
    );
  });

  it.each(INVISIBLE)('strips invisible character U+%s', (_hex, codePoint) => {
    expect(inlineSafe(`a${chars(codePoint)}b`)).toBe('ab');
  });

  it.each(codePointRows(0x200c, 0x200d, 0xfe0f, 0xe0100))(
    'keeps joiner or variation selector U+%s',
    (_hex, codePoint) => {
      expect(inlineSafe(`a${chars(codePoint)}b`)).toBe(`a${chars(codePoint)}b`);
    },
  );

  /**
   * Linear time from 5k to 320k characters, doubling. Every measurement
   * encodes the same 320k total characters, so a 5k call is timed over a batch,
   * and keeps the least of three samples. The 5k baseline is timed again beside
   * each larger size, and the full-span growth is the least over two such pairs,
   * so a core switch between a baseline and a size cannot read as growth. The
   * CPU cap applies at each size before the next runs.
   */
  describe('time on upstream-sized text', () => {
    const TOTAL = 320_000;
    const repeatTo = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));
    /** Thread CPU of one call on `text`: the least of three batches of `TOTAL / text.length` calls. */
    const perCallMs = (text: string) => {
      const runs = Math.max(1, Math.round(TOTAL / text.length));
      const batch = () =>
        cpuMs(() => {
          for (let run = 0; run < runs; run++) inlineSafe(text);
        });
      return Math.min(batch(), batch(), batch()) / runs;
    };

    it.each([
      ['one long line ending in a break', (n: number) => `${repeatTo('§1 x', n)}\ny`],
      ['breaks throughout', (n: number) => repeatTo('  \r\n', n)],
      ['block markers at every line start', (n: number) => repeatTo('# x\n- \n1. \n> q\n', n)],
      ['unclosed openers on every line', (n: number) => repeatTo('<a[&#1\\\n', n)],
      [
        'Unicode breaks and controls throughout',
        (n: number) => repeatTo(`a\u0085\u0007b${chars(0x2028)}`, n),
      ],
      ['a trailing space run before a break', (n: number) => `x${' '.repeat(n)}\ny`],
      ['a long digit run', (n: number) => '9'.repeat(n)],
    ])('encodes %s in linear time', cpuTest, (_name, make) => {
      const base = make(5000);
      inlineSafe(base);
      let growth = Number.POSITIVE_INFINITY;
      for (let size = 10_000; size <= TOTAL; size *= 2) {
        const text = make(size);
        inlineSafe(text);
        growth = Number.POSITIVE_INFINITY;
        for (let round = size === TOTAL ? 2 : 1; round > 0; round--) {
          const baseMs = perCallMs(base);
          const sizeMs = perCallMs(text);
          expect(sizeMs * (TOTAL / text.length), `${TOTAL} characters in ${size}`).toBeLessThan(
            500,
          );
          growth = Math.min(growth, sizeMs / baseMs);
        }
      }
      // 64 for linear work over the 5k → 320k span, 4,096 for quadratic.
      expect(growth).toBeLessThan(256);
    });
  });
});

describe('quoteBlock', () => {
  it('prefixes each line and keeps blank lines as a bare marker', () => {
    expect(quoteBlock('one\n\ntwo')).toBe('> one\n>\n> two');
  });

  it('normalizes CRLF, CR, and Unicode line breaks to newlines', () => {
    expect(quoteBlock('a\r\nb\rc')).toBe('> a\n> b\n> c');
    expect(quoteBlock(`a${chars(0x2028)}b${chars(0x2029)}c${chars(0x85)}d`)).toBe(
      '> a\n> b\n> c\n> d',
    );
  });

  it('keeps every line of injected markup inside the quote', () => {
    const out = quoteBlock('text\r\n# Heading\r\n```\r\ncode');
    for (const line of out.split('\n')) expect(line.startsWith('>')).toBe(true);
  });

  it('strips controls and bidi characters but keeps tabs', () => {
    expect(quoteBlock(`a${chars(0)}b${chars(0x1b)}c${chars(0x202e)}d${chars(0x80)}e\tf`)).toBe(
      '> abcde\tf',
    );
    expect(quoteBlock(`a${chars(0xb)}b${chars(0xc)}c`)).toBe('> abc');
  });

  it('marks a trailing newline as an empty quoted line', () => {
    expect(quoteBlock('a\n')).toBe('> a\n>');
  });

  it('renders an empty string as one empty quote line', () => {
    expect(quoteBlock('')).toBe('>');
  });

  it('renders link, image, HTML, and code syntax literally', () => {
    expect(
      quoteBlock('![p](https://x.test/p.png) [click](https://x.test) <img src=x> `code` (note)!'),
    ).toBe(
      '> !\\[p\\](https://x.test/p.png) \\[click\\](https://x.test) \\<img src=x> \\`code\\` (note)!',
    );
  });

  it('doubles a backslash run in front of an escaped character, so the escape holds', () => {
    expect(quoteBlock('\\[x](https://x.test)\n\\\\<b>')).toBe(
      '> \\\\\\[x\\](https://x.test)\n> \\\\\\\\\\<b>',
    );
  });

  it('renders a tag that entity decoding produced as text', () => {
    expect(quoteBlock(htmlToText('<p>&lt;img src=x onerror=alert(1)&gt;</p>'))).toBe(
      '> \\<img src=x onerror=alert(1)>',
    );
  });

  it.each(INVISIBLE)('strips invisible character U+%s', (_hex, codePoint) => {
    expect(quoteBlock(`a${chars(codePoint)}b`)).toBe('> ab');
  });

  it('keeps joiners and variation selectors, so emoji sequences survive', () => {
    const family = '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}';
    expect(quoteBlock(`${family} \u2764\ufe0f a\u200cb`)).toBe(`> ${family} \u2764\ufe0f a\u200cb`);
  });
});

describe('printableUrl', () => {
  it('percent-encodes square brackets and leaves other URL characters alone', () => {
    expect(markdownText(printableUrl('https://x.test/a[1]/b%20c?q=[x]&r=(y)'))).toBe(
      'https://x.test/a%5B1%5D/b%20c?q=%5Bx%5D&r=(y)',
    );
  });

  it('percent-encodes whitespace, line breaks, and control and bidi characters', () => {
    expect(markdownText(printableUrl('https://x.test/a b\r\n# Injected\u0007\u0085 ‮'))).toBe(
      'https://x.test/a%20b%0D%0A#%20Injected%07%C2%85%E2%80%A8%E2%80%AE',
    );
  });

  it('leaves an already-encoded url as it was', () => {
    const url = 'https://www.artic.edu/iiif/audio/970%20fixed.mp3';
    expect(markdownText(printableUrl(url))).toBe(url);
  });

  it('percent-encodes angle brackets, quotes, and backticks', () => {
    expect(markdownText(printableUrl('https://x.test/<script>"q"\'s\'`t`'))).toBe(
      'https://x.test/%3Cscript%3E%22q%22%27s%27%60t%60',
    );
  });

  it('percent-encodes invisible characters', () => {
    expect(markdownText(printableUrl(`https://x.test/a${chars(0x200b)}b${chars(0xe0041)}c`))).toBe(
      'https://x.test/a%E2%80%8Bb%F3%A0%81%81c',
    );
  });
});

describe('httpUrl', () => {
  it.each([
    'https://www.artic.edu/exhibitions/1',
    'http://www.artic.edu/exhibitions/1',
    'HTTPS://imgix.example.test/x.jpg',
    'https://www.artic.edu/iiif/audio/970%20fixed.mp3',
    'https://www.artic.edu/assets/a[1]',
  ])('keeps %s as received', (url) => {
    expect(httpUrl(url)).toBe(url);
  });

  it.each([
    'javascript:alert(document.cookie)',
    'JavaScript:alert(1)',
    'data:image/png;base64,AAAA',
    'ftp://x.test/a',
    'file:///etc/passwd',
    'mailto:a@x.test',
    '//x.test/a',
    '/relative/path',
    'not a url',
    '',
    '   ',
  ])('treats %j as absent', (value) => {
    expect(httpUrl(value)).toBeUndefined();
  });

  it('treats a non-string as absent', () => {
    expect(httpUrl(null)).toBeUndefined();
    expect(httpUrl(undefined)).toBeUndefined();
    expect(httpUrl(42)).toBeUndefined();
  });
});

describe('iiifBaseUrl', () => {
  it('keeps an https base on the museum IIIF host as received', () => {
    expect(iiifBaseUrl(IIIF)).toBe(IIIF);
    expect(iiifBaseUrl('https://www.artic.edu/iiif/3')).toBe('https://www.artic.edu/iiif/3');
  });

  it.each([
    'javascript:alert(1)',
    'http://www.artic.edu/iiif/2',
    'https://iiif.example.test/2',
    'https://www.artic.edu.example.test/iiif/2',
    'https://www.artic.edu@example.test/iiif/2',
    'https://www.artic.edu:8443/iiif/2',
    'not a url',
    '',
    null,
    undefined,
  ])('falls back to the built-in base for %j', (value) => {
    expect(iiifBaseUrl(value)).toBe(FALLBACK_IIIF_URL);
  });
});

describe('iiifImageId', () => {
  it('keeps a uuid-shaped image id', () => {
    expect(iiifImageId('11111111-2222-3333-4444-555555555555')).toBe(
      '11111111-2222-3333-4444-555555555555',
    );
    expect(iiifImageId('2d484387-2509-5e8e-2c43-22f9981972eb')).toBe(
      '2d484387-2509-5e8e-2c43-22f9981972eb',
    );
  });

  it.each([
    '../x?y',
    'abc',
    '11111111-2222-3333-4444-555555555555/../../x',
    '11111111-2222-3333-4444-555555555555\n',
    '11111111-2222-3333-4444-55555555555',
    '',
    null,
    42,
  ])('treats %j as absent', (value) => {
    expect(iiifImageId(value)).toBeUndefined();
  });
});

describe('constructed URLs', () => {
  it('builds web, manifest, image, and info URLs', () => {
    expect(artworkWebUrl(27992)).toBe('https://www.artic.edu/artworks/27992');
    expect(articleWebUrl(105)).toBe('https://www.artic.edu/articles/105');
    expect(manifestUrl(27992)).toBe('https://api.artic.edu/api/v1/artworks/27992/manifest.json');
    expect(iiifImageUrl(IIIF, 'abc', 843)).toBe(`${IIIF}/abc/full/843,/0/default.jpg`);
    expect(iiifImageUrl(IIIF, 'abc', 1686)).toBe(`${IIIF}/abc/full/1686,/0/default.jpg`);
    expect(iiifInfoUrl(IIIF, 'abc')).toBe(`${IIIF}/abc/info.json`);
  });

  it('exposes the fallback IIIF base', () => {
    expect(FALLBACK_IIIF_URL).toBe(IIIF);
  });

  it('builds an image URL at any requested width', () => {
    expect(iiifImageUrl(IIIF, 'abc', 557)).toBe(`${IIIF}/abc/full/557,/0/default.jpg`);
  });
});

describe('sourceWidth', () => {
  it.each([
    [557, 557],
    [1, 1],
    [16_657, 16_657],
  ])('reads %o as a source width', (value, expected) => {
    expect(sourceWidth(value)).toBe(expected);
  });

  it.each([0, -557, 557.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '557', null, undefined])(
    'treats %o as no known width',
    (value) => {
      expect(sourceWidth(value)).toBeUndefined();
    },
  );
});

describe('unsizedUrlClause', () => {
  it('names the one url of a single image', () => {
    expect(unsizedUrlClause(1)).toBe(
      'its url requests 843 px, which the museum refuses for a source narrower than that',
    );
  });

  it.each([2, 100])('names the url of each of %i images', (images) => {
    expect(unsizedUrlClause(images)).toBe(
      'the url of each requests 843 px, which the museum refuses for a source narrower than that',
    );
  });
});

/**
 * The museum's IIIF server refuses a size above the source (403) and redirects some 1686 px
 * requests to the 843 px file, so `url` asks for at most the source width and `url_large` is
 * offered only where a 1686 px image can exist.
 */
describe('iiifImageLinks', () => {
  const at = (width: number) => `${IIIF}/img/full/${width},/0/default.jpg`;

  it.each([
    ['unknown', undefined, true, 843, true],
    ['unknown, in copyright', undefined, false, 843, false],
    ['zero, read as unknown', 0, true, 843, true],
    ['fractional, read as unknown', 557.5, true, 843, true],
    ['1 px', 1, true, 1, false],
    ['557 px', 557, true, 557, false],
    ['842 px', 842, true, 842, false],
    ['843 px', 843, true, 843, false],
    ['844 px', 844, true, 843, false],
    ['1,685 px', 1685, true, 843, false],
    ['1,686 px', 1686, true, 843, true],
    ['1,686 px, in copyright', 1686, false, 843, false],
    ['16,657 px', 16_657, true, 843, true],
  ])('a source width %s', (_name, width, isPublicDomain, urlWidth, large) => {
    expect(iiifImageLinks(IIIF, 'img', isPublicDomain, width)).toEqual({
      url: at(urlWidth as number),
      ...(large && { url_large: at(1686) }),
      iiif_info_url: `${IIIF}/img/info.json`,
    });
  });
});

describe('buildImage', () => {
  const thumbnail = { alt_text: 'A picture', width: 3000, height: 2400 };

  it('is absent without an image id', () => {
    expect(buildImage(IIIF, undefined, true, thumbnail)).toBeUndefined();
    expect(buildImage(IIIF, '', true, thumbnail)).toBeUndefined();
  });

  it('gives a public-domain image the large URL and public_domain rights', () => {
    expect(buildImage(IIIF, 'img', true, thumbnail)).toEqual({
      url: `${IIIF}/img/full/843,/0/default.jpg`,
      url_large: `${IIIF}/img/full/1686,/0/default.jpg`,
      iiif_info_url: `${IIIF}/img/info.json`,
      alt_text: 'A picture',
      width: 3000,
      height: 2400,
      rights: 'public_domain',
    });
  });

  it('requests the source width for a primary narrower than 843 px, with no large URL', () => {
    expect(buildImage(IIIF, 'img', true, { width: 557, height: 768 })).toEqual({
      url: `${IIIF}/img/full/557,/0/default.jpg`,
      iiif_info_url: `${IIIF}/img/info.json`,
      width: 557,
      height: 768,
      rights: 'public_domain',
    });
  });

  it('withholds the large URL from a public-domain primary narrower than 1686 px', () => {
    const image = buildImage(IIIF, 'img', true, { width: 1200, height: 900 });
    expect(image?.url).toBe(`${IIIF}/img/full/843,/0/default.jpg`);
    expect(image).not.toHaveProperty('url_large');
  });

  it('withholds the large URL from an in-copyright image', () => {
    const image = buildImage(IIIF, 'img', false, thumbnail);
    expect(image?.rights).toBe('in_copyright');
    expect(image?.url).toBe(`${IIIF}/img/full/843,/0/default.jpg`);
    expect(image).not.toHaveProperty('url_large');
  });

  it('omits what the thumbnail lacks and never carries lqip', () => {
    const sparse = buildImage(IIIF, 'img', true, null);
    expect(sparse).toEqual({
      url: `${IIIF}/img/full/843,/0/default.jpg`,
      url_large: `${IIIF}/img/full/1686,/0/default.jpg`,
      iiif_info_url: `${IIIF}/img/info.json`,
      rights: 'public_domain',
    });
    const withLqip = buildImage(IIIF, 'img', true, {
      lqip: 'data:image/gif;base64,AAAA',
      alt_text: '',
      width: Number.NaN,
      height: null,
    } as never);
    expect(withLqip).not.toHaveProperty('alt_text');
    expect(withLqip).not.toHaveProperty('width');
    expect(withLqip).not.toHaveProperty('height');
    expect(JSON.stringify(withLqip)).not.toContain('lqip');
  });

  it('keeps a zero width as a real value, and builds the URLs as for an unknown width', () => {
    expect(buildImage(IIIF, 'img', true, { width: 0, height: 0 })).toMatchObject({
      url: `${IIIF}/img/full/843,/0/default.jpg`,
      url_large: `${IIIF}/img/full/1686,/0/default.jpg`,
      width: 0,
      height: 0,
    });
  });
});

describe('normalizePhraseQuotes', () => {
  it.each([
    ['“blue vase”', '"blue vase"'],
    ['«blue vase»', '"blue vase"'],
    ['„blue vase“', '"blue vase"'],
    ['„blue vase”', '"blue vase"'],
    ['“foo” “bar”', '"foo" "bar"'],
    ['„a“ „b”', '"a" "b"'],
    ['„a“ “b”', '"a" "b"'],
    ['“a””', '"a"”'],
  ])('normalizes matched typographic phrase %j to %j', (input, expected) => {
    expect(normalizePhraseQuotes(input)).toBe(expected);
  });

  it.each([
    ['“portrait of a "young" man”', '"portrait of a  young  man"'],
    ['«a "b" c»', '"a  b  c"'],
    ['“6" Square”', '"6  Square"'],
    ['“foo “bar” baz”', '"foo “bar” baz"'],
    ['“foo “bar”', '“foo "bar"'],
    ['“a «b” c»', '"a «b" c»'],
    ['“a «b” c «d» e»', '"a «b" c "d" e»'],
    ['«a “b» c «d» e”', '"a “b" c "d" e”'],
    ['“a «b» c”', '"a «b» c"'],
    ['“a «b» c «d» e”', '"a «b» c «d» e"'],
    ['“x” “a «b» c «d» e”', '"x" "a «b» c «d» e"'],
    ['«a “b” c»', '"a “b” c"'],
  ])('handles nested and mixed quotes in %j -> %j', (input, expected) => {
    expect(normalizePhraseQuotes(input)).toBe(expected);
  });

  it.each([
    '"portrait of a “young” man"',
    '"27” monitor"',
    '"27” monitor',
    '"a \\" “b”"',
    '"   " monet',
    '“portrait "portrait of a “young” man"',
    '«foo "a “b” c"',
    '“a "b \\" “c”" d',
    '“a "b “c”',
    '“x "a “b" c”',
  ])('leaves straight-quoted segment %j verbatim', (input) => {
    expect(normalizePhraseQuotes(input)).toBe(input);
  });

  it('normalizes typographic pairs outside a straight-quoted segment after an unclosed opener', () => {
    expect(normalizePhraseQuotes('“a "b «c» d" “e”')).toBe('“a "b «c» d" "e"');
    expect(normalizePhraseQuotes('“x “a "b” c "d “e” f"')).toBe('“x "a  b" c "d “e” f"');
    expect(normalizePhraseQuotes('“x “"” "foo “bar”"')).toBe('“x “ ” "foo “bar”"');
  });

  it.each([
    ['“foo\\” the bar', '"foo\\ " the bar', '"foo\\ " bar'],
    ['“foo\\\\” the bar', '"foo\\\\" the bar', '"foo\\\\" bar'],
    ['“foo\\\\\\” the bar', '"foo\\\\\\ " the bar', '"foo\\\\\\ " bar'],
  ])(
    'guards trailing backslashes in %j -> %j (withoutStopWords: %j)',
    (input, normalized, wosw) => {
      expect(normalizePhraseQuotes(input)).toBe(normalized);
      expect(withoutStopWords(normalized)).toBe(wosw);
    },
  );

  it.each([
    '“blue vase',
    'blue vase”',
    '«blue',
    'blue»',
    '6” x 8”',
    '6″ x 8″',
    '10”',
    'Cow’s Skull',
    '‘blue vase’',
  ])('leaves unpaired, inch/prime, and single-quote text %j untouched', (input) => {
    expect(normalizePhraseQuotes(input)).toBe(input);
  });

  it('keeps empty and non-term pairs safe without wrapping or stranding straight quotes', () => {
    for (const nonTerm of ['“”', '«»', '“   ”', '““””', '««»»', '“«»”', '“—”', '“\\”', '“&”']) {
      expect(normalizePhraseQuotes(nonTerm)).toBe(nonTerm);
      expect(classifyQuery(nonTerm)).toBe('no_terms');
      expect(normalizePhraseQuotes(`${nonTerm} monet`)).toBe(`${nonTerm} monet`);
      expect(withoutStopWords(normalizePhraseQuotes(`${nonTerm} monet`))).toBe('monet');
    }
    expect(normalizePhraseQuotes('“★”')).toBe('"★"');
    expect(normalizePhraseQuotes('“"”')).toBe('“ ”');
    expect(classifyQuery(normalizePhraseQuotes('“"”'))).toBe('no_terms');
    expect(normalizePhraseQuotes('“"” monet')).toBe('“ ” monet');
    expect(withoutStopWords(normalizePhraseQuotes('“"” monet'))).toBe('monet');
    expect(normalizePhraseQuotes('«""» monet')).toBe('«  » monet');
    expect(withoutStopWords(normalizePhraseQuotes('«""» monet'))).toBe('monet');
    // Straight whitespace-only quotes remain untouched.
    expect(withoutStopWords(normalizePhraseQuotes('"   " monet'))).toBe('"   " monet');
  });

  it('composes with rankingParam and simpleQuery across quote forms and stop words', () => {
    for (const phrase of ['“blue vase”', '«blue vase»', '„blue vase“', '„blue vase”']) {
      expect(rankingParam(phrase)).toEqual({ q: 'blue vase' });
      expect(simpleQuery(phrase)).toEqual({
        simple_query_string: { query: '"blue vase"', default_operator: 'and' },
      });
      expect(simpleQuery(phrase, ['provenance_text'])).toEqual({
        simple_query_string: {
          query: '"blue vase"',
          fields: ['provenance_text'],
          default_operator: 'and',
        },
      });
    }
    expect(rankingParam('“1884”')).toEqual({});
    expect(rankingParam('“#facade”')).toEqual({});
    expect(rankingParam('“portrait of a "young" man”')).toEqual({
      q: 'portrait of a young man',
    });
    expect(simpleQuery('“the blue vase” of the')).toEqual({
      simple_query_string: { query: '"the blue vase"', default_operator: 'and' },
    });
    expect(simpleQuery('“foo\\” the bar')).toEqual({
      simple_query_string: { query: '"foo\\ " bar', default_operator: 'and' },
    });
  });

  it.each([
    ['unclosed “', (n: number) => '“'.repeat(n)],
    ['unclosed „', (n: number) => '„'.repeat(n)],
    ['unclosed «', (n: number) => '«'.repeat(n)],
    ['alternating “«', (n: number) => '“«'.repeat(Math.ceil(n / 2))],
    ['nested “...«...»', (n: number) => `${'“'.repeat(n / 2)}«${'»'.repeat(n / 2)}`],
    ['deeply nested “...“...”...', (n: number) => `${'“'.repeat(n / 2)}${'”'.repeat(n / 2)}`],
    ['many pairs', (n: number) => '“a” '.repeat(Math.ceil(n / 4))],
    [
      'interleaved overlap after many pairs',
      (n: number) => {
        const k = Math.max(1, Math.floor(n / 6));
        return `“${'«'.repeat(k)}” ${'«a» '.repeat(k)}${'»'.repeat(k)}`;
      },
    ],
    ['unclosed straight + curly', (n: number) => `"${'“a”'.repeat(Math.ceil(n / 3))}`],
    [
      'unclosed curly before many straight-quoted curly phrases',
      (n: number) => `“${'"“a”" '.repeat(Math.ceil(n / 6))}`,
    ],
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(Math.ceil(n / 4))}\ny`],
    ['breaks throughout', (n: number) => '  \r\n'.repeat(Math.ceil(n / 4))],
  ])('runs in linear time on %s', cpuTest, (_name, make) => {
    expectLinearTime(make, normalizePhraseQuotes);
  });
});

describe('rankingText', () => {
  it.each([
    'water lilies',
    'monet',
    'nighthawks | lilies',
    'monet -lilies',
    'monet +lilies',
    'nighthawk*',
    '(water lilies)',
    'nighthwks~1',
    'a&b=c#d é ?x',
    'van gogh 漢字',
  ])('passes plain text %j through unchanged', (query) => {
    expect(rankingText(query)).toBe(query);
  });

  it.each([
    ['"Ferris Bueller"', 'Ferris Bueller'],
    ['"Chicago Artists"', 'Chicago Artists'],
    ['"nighthawks" | "water lilies"', 'nighthawks | water lilies'],
    ['monet | "van gogh"', 'monet | van gogh'],
    ['"van gogh" | monet', 'van gogh | monet'],
    ['"la grande" -jatte | (sunday)', 'la grande -jatte | (sunday)'],
  ])('turns the quotes of paired phrases in %j into word breaks', (query, expected) => {
    expect(rankingText(query)).toBe(expected);
  });

  it.each([
    ['"water lilies', 'water lilies'],
    ['water "lilies', 'water lilies'],
    ['water lilies"', 'water lilies'],
    ['"a" "b', 'a b'],
  ])('drops an unterminated quote in %j', (query, expected) => {
    expect(rankingText(query)).toBe(expected);
  });

  it('keeps the words on either side of a quote apart', () => {
    expect(rankingText('foo"bar"baz')).toBe('foo bar baz');
  });

  it.each([
    ['grande jatte 1884', 'grande jatte'],
    ['monet 1891', 'monet'],
    ['3 musicians', 'musicians'],
    ['19th century chair', 'century chair'],
    ['chicago 1893 fair', 'chicago fair'],
    ['1st 2nd third', 'third'],
    ['grande jatte "1884"', 'grande jatte'],
    ['x"1884', 'x'],
  ])('drops the digit-led words of %j', (query, expected) => {
    expect(rankingText(query)).toBe(expected);
  });

  it.each([
    'monet +1891',
    'monet -1891',
    'monet (1891)',
    'monet .5',
    'a1884',
    'monet ½',
    'monet ３',
  ])('keeps %j, where no word starts with an ASCII digit', (query) => {
    expect(rankingText(query)).toBe(query);
  });

  it.each([
    ['monet\t1891', 'monet'],
    ['monet\n1891', 'monet'],
    [`monet${chars(0xa0)}1891`, 'monet'],
    [`${chars(0)}1884 monet`, 'monet'],
  ])('treats any whitespace or NUL as a word break in %j', (query, expected) => {
    expect(rankingText(query)).toBe(expected);
  });

  it('collapses whitespace runs and trims the ends', () => {
    expect(rankingText('  impressionist   prints  ')).toBe('impressionist prints');
  });

  it.each(['#facade', '#FF00aa', '#000000', '"#facade"', '#facade 1884', '1884 #facade'])(
    'sends no ranking text when %j leaves exactly a six-digit hex color',
    (query) => {
      expect(rankingText(query)).toBe('');
    },
  );

  it.each(['#abc', '#facad', '#facade1', '#facadeg', 'facade', '# facade', '#facade x'])(
    'keeps %j, which is not a six-digit hex color',
    (query) => {
      expect(rankingText(query)).toBe(query);
    },
  );

  it.each(['1884', '"1884"', '3 1/2', '""', '"', '   ', ''])(
    'sends no ranking text when nothing remains of %j',
    (query) => {
      expect(rankingText(query)).toBe('');
    },
  );

  it('never returns a quote, a digit-led word, or edge whitespace', () => {
    const samples = [
      '"a 1 "b 2" c 3',
      ' "x"  "y" ',
      '1 2 3 a "4" b"5"c',
      '"#abcdef" 7',
      '\t"9"\n10 z',
    ];
    for (const query of samples) {
      const text = rankingText(query);
      expect(text).not.toContain('"');
      expect(text).toBe(text.trim());
      for (const word of text.split(' ')) expect(word).not.toMatch(/^[0-9]/);
    }
  });
});

describe('withoutStopWords', () => {
  /** Elasticsearch's `_english_` stop list. */
  const ENGLISH_STOP_WORDS = [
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
  ];

  it('covers the 33 words of the list', () => {
    expect(new Set(ENGLISH_STOP_WORDS).size).toBe(33);
  });

  it.each(ENGLISH_STOP_WORDS)('leaves out %j beside another word', (word) => {
    expect(withoutStopWords(`monet ${word}`)).toBe('monet');
    expect(withoutStopWords(`${word.toUpperCase()} monet`)).toBe('monet');
    expect(withoutStopWords(`monet+${word}`)).toBe('monet');
    expect(withoutStopWords(`${word.toUpperCase()}+monet`)).toBe('monet');
  });

  it.each([
    ['monet +the', 'monet'],
    ['monet+ the', 'monet'],
    ['monet + the', 'monet'],
    ['monet++the+of', 'monet'],
    ['the+old+the+guitarist', 'old+guitarist'],
    ['(the+monet)+the', '(monet)'],
    ['monet+the | manet', 'monet | manet'],
    ['monet | the+manet', 'monet | manet'],
    ['monet+the -haystacks', 'monet -haystacks'],
    ['"the+artist"+the', '"the+artist"'],
    ['the+"the artist"', '"the artist"'],
    ['monet+it’s,', 'monet'],
    ['monet+&+the', 'monet'],
    ['monet\\\\+the', 'monet\\\\'],
  ])('drops required stop words at AND joins in %j', (query, expected) => {
    expect(withoutStopWords(query)).toBe(expected);
  });

  it.each([
    ['A Sunday on La Grande Jatte', 'Sunday La Grande Jatte'],
    ['The Old Guitarist', 'Old Guitarist'],
    ['Bathers by a River', 'Bathers River'],
    ['Monet and Chicago', 'Monet Chicago'],
    ['the bedroom', 'bedroom'],
    ['the, Old Guitarist', 'Old Guitarist'],
    ['Picasso it’s', 'Picasso'],
    ["Picasso it's", 'Picasso'],
    ["Picasso IT'S!", 'Picasso'],
    ['bedroom, the.', 'bedroom,'],
    ['the | monet', '| monet'],
    ['the\tbedroom\nof\r\nmonet', 'bedroom\nmonet'],
  ])('leaves the stop words out of %j', (query, expected) => {
    expect(withoutStopWords(query)).toBe(expected);
  });

  it.each([
    ['"the old guitarist" of the', '"the old guitarist"'],
    ['of "the old', '"the old'],
    ['"a" the "b"', '"a" "b"'],
    ['monet the"water lilies"', 'monet"water lilies"'],
    ['"water lilies"the monet', '"water lilies"monet'],
  ])('keeps quoted phrases as typed in %j', (query, expected) => {
    expect(withoutStopWords(query)).toBe(expected);
  });

  it.each([
    'PC-11',
    'horses',
    "O'Keeffe",
    '1942.51',
    'monet*',
    'impressionist  prints',
    '"the old guitarist"',
    '"the old guitarist',
    'monet -the',
    'monet the*',
    'monet the~1',
    'monet|the',
    'monet +the*',
    'monet+the~1',
    'monet+-the',
    'monet+manet',
    'monet\\+the',
    'monet "the+artist"',
    'monet "the+artist',
    'the+of',
    '+the',
    'C++',
    `the${chars(0xa0)}monet`,
    "monet it,'s",
    'those which I thee',
    '',
  ])('sends %j byte for byte, having no stop word to leave out', (query) => {
    expect(withoutStopWords(query)).toBe(query);
  });

  it.each(['the', 'The and Of', '  the  ', 'it’s, a'])(
    'sends %j unchanged when it holds only stop words',
    (query) => {
      expect(withoutStopWords(query)).toBe(query);
    },
  );

  it.each([
    ['the -monet', '-monet'],
    ['(monet) of (manet)', '(monet) (manet)'],
  ])('leaves the stop words out of %j beside an operator-carrying word', (query, expected) => {
    expect(withoutStopWords(query)).toBe(expected);
  });

  /** `simple_query_string` ends a word at `(` and `)`, so what touches one is a word of its own. */
  const VOGUE = 'Black & White Vogue Cover';
  it.each([
    ...[',', ';', ':', '.', '!', '?', "'", '’', ',;'].map((mark) => [
      `${VOGUE} (Jean Patchett)${mark} New York`,
      'Black White Vogue Cover (Jean Patchett)New York',
    ]),
    [`${VOGUE} New York (Jean Patchett).`, 'Black White Vogue Cover New York (Jean Patchett)'],
    [`${VOGUE} Jean Patchett), New York`, 'Black White Vogue Cover Jean Patchett)New York'],
    [`${VOGUE} ,(Jean Patchett) New York`, 'Black White Vogue Cover(Jean Patchett) New York'],
    [
      "Henri Degas and His Niece Lucie Degas (The Artist's Uncle and Cousin)",
      "Henri Degas His Niece Lucie Degas (Artist's Uncle Cousin)",
    ],
    ['(Monet), Chicago', '(Monet)Chicago'],
    ['(bedroom), van gogh', '(bedroom)van gogh'],
    ['monet (the)', 'monet ()'],
    ['monet (the) chicago', 'monet () chicago'],
    ['(Monet and the) Chicago', '(Monet) Chicago'],
    ['(monet)the chicago', '(monet)chicago'],
    ['the(monet)', '(monet)'],
    ['((the monet))', '((monet))'],
    ['monet -(the haystacks)', 'monet -(haystacks)'],
    ['(monet) (the, manet)', '(monet) (manet)'],
  ])('leaves a word beside a parenthesis out of %j as it would a spaced one', (query, expected) => {
    expect(withoutStopWords(query)).toBe(expected);
  });

  it.each([
    'Black White Vogue Cover [Jean Patchett], New York',
    'Black White Vogue Cover (Jean Patchett) New York',
    'Black White Vogue Cover (Jean Patchett New York',
    'Black White Vogue Cover,(Jean Patchett) New York',
    '(monet | manet) chicago',
    '(monet | manet)chicago',
  ])('sends %j byte for byte: no word beside its parenthesis is noise or a stop word', (query) => {
    expect(withoutStopWords(query)).toBe(query);
  });

  it.each(['(the)', '(the),', '( the ) ,', '(The) & (of)'])(
    'keeps %j, whose only term sits beside a parenthesis',
    (query) => {
      expect(classifyQuery(query)).toBe('terms');
      expect(withoutStopWords(query)).toMatch(/the/i);
    },
  );

  it.each(['the | a', 'The | AN | of', 'the -', 'a + the', 'the  |  a  |  of', 'the++a | of'])(
    'sends %j unchanged when only operators would remain beside its stop words',
    (query) => {
      expect(withoutStopWords(query)).toBe(query);
    },
  );

  it.each([
    'monet - haystacks',
    'Dove + cloud',
    'monet | manet',
    '( monet | manet ) chicago',
    'mone*',
    '-monet',
    '"Currier & Ives"',
    'monet "&"',
    'Picasso ©',
    'Picasso ®',
    'Picasso ½',
    // The index keeps `★` as a token: 0.4.0 found the one work whose text holds it.
    'Guston ★',
    'Tiffany Co.',
    'monet ~2',
  ])('sends %j byte for byte: syntax, phrases, and punctuation inside a word stay', (query) => {
    expect(withoutStopWords(query)).toBe(query);
  });

  it.each(['*', '&', '-*', '* *', '""', '& | *', '... ?', `${chars(0x301)}`])(
    'sends %j as typed when it holds no letter, number, or symbol',
    (query) => {
      expect(withoutStopWords(query)).toBe(query);
    },
  );

  it.each([
    ['Currier & Ives', 'Currier Ives'],
    ['Arts & Crafts', 'Arts Crafts'],
    ['Tiffany & Co.', 'Tiffany Co.'],
    ['Chicago / Illinois', 'Chicago Illinois'],
    ['Sargent — portrait', 'Sargent portrait'],
    ['35 × 43', '35 43'],
    ['van gogh *', 'van gogh'],
    ['monet -*', 'monet'],
    ['monet *~', 'monet'],
    ['monet | *', 'monet |'],
    ['monet -&', 'monet'],
    ['monet ( & )', 'monet ( )'],
    ['& monet', 'monet'],
    ['monet & &', 'monet'],
    ['& & monet ...', 'monet'],
    ['北斎 &', '北斎'],
    [`Picasso ${chars(0x301)}`, 'Picasso'],
    ['Currier\t&\nIves', 'Currier\tIves'],
  ])('leaves the lone punctuation and symbols out of %j', (query, expected) => {
    expect(withoutStopWords(query)).toBe(expected);
  });

  it.each([
    ['the &', 'the'],
    ['the & monet', 'monet'],
    ['Currier & the Ives', 'Currier Ives'],
    ['"the old guitarist" & of', '"the old guitarist"'],
  ])('leaves punctuation, then stop words, out of %j', (query, expected) => {
    expect(withoutStopWords(query)).toBe(expected);
  });

  it.each([
    ['repeated stop words', (n: number) => 'the '.repeat(Math.ceil(n / 4))],
    ['AND joins', (n: number) => `monet+${'the+'.repeat(Math.ceil(n / 4))}artist`],
    [
      'a long separator before repeated stop words',
      (n: number) => `water${' '.repeat(n / 2)}${'the '.repeat(n / 8)}lilies`,
    ],
    ['escaped joins', (n: number) => 'a\\+the+'.repeat(Math.ceil(n / 7))],
    [
      'one long word ending in punctuation',
      (n: number) => `${'a'.repeat(n / 2)}${','.repeat(n / 2)}x`,
    ],
    ['punctuation runs between letters', (n: number) => 'a,,,,,,x '.repeat(Math.ceil(n / 9))],
    ['an unterminated phrase', (n: number) => `"${'the '.repeat(Math.ceil(n / 4))}`],
    ['an operator run between stop words', (n: number) => `the ${'|'.repeat(n)} a`],
    ['operators and stop words alternating', (n: number) => 'the | '.repeat(Math.ceil(n / 6))],
    ['many short phrases', (n: number) => '"a" the '.repeat(Math.ceil(n / 8))],
    // UTF-16, matching the ’s form of the stop-word pattern.
    ['curly-apostrophe stop words throughout', (n: number) => 'it’s '.repeat(Math.ceil(n / 5))],
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(Math.ceil(n / 4))}\ny`],
    ['breaks throughout', (n: number) => '  \r\n'.repeat(Math.ceil(n / 4))],
  ])('runs in linear time on %s', cpuTest, (_name, make) => {
    expectLinearTime(make, withoutStopWords);
  });
});

describe('artistMatchText', () => {
  it.each([
    ['the Monet', 'Monet'],
    ['The Moros', 'Moros'],
    ['An Te Liu', 'Te Liu'],
    ['a Ge', 'Ge'],
    ['The, Monet', 'Monet'],
    ['& the Monet', 'Monet'],
    ['Claude the Monet', 'Claude Monet'],
    ['Master of Palanquinos', 'Master Palanquinos'],
    ['Currier and Ives', 'Currier and Ives'],
    ['the Pond and Pond', 'Pond and Pond'],
    ['Pond and', 'Pond'],
    ['Pond and Pond and', 'Pond and Pond'],
    ['Caron a Lille', 'Caron a Lille'],
    ['Israhel van Meckenem, the Younger', 'Israhel van Meckenem, Younger'],
    ['Monet the', 'Monet'],
    ['William Will', 'William'],
    ['Currier & Ives', 'Currier Ives'],
    ['The\tA.\nMoore', 'A.\nMoore'],
  ])('leaves a leading article, later stop words, and lone punctuation out of %j', (name, sent) => {
    expect(artistMatchText(name)).toBe(sent);
  });

  it.each([
    'Will Wilson',
    'WILL Simons',
    'On Kawara',
    'To Shi',
    'Not Vital',
    'A. Carter',
    'a. duplessis',
    'A. A. Moore',
    'An. Example',
    'Kenneth A. Schroeder',
    'John J. A. Murphy',
    'Master W A H',
    'I A',
    'Baudouine, Charles A.',
    'Pieter Bruegel (the Elder),',
    '"the Monet"',
    'Claude "the" Monet',
  ])('sends %j as typed: no word in it is one the rule leaves out', (name) => {
    expect(artistMatchText(name)).toBe(name);
  });

  it.each(['The', 'of the', 'Will the', 'A.', 'the and of', '  The  '])(
    'sends %j, stop words alone, as typed',
    (name) => {
      expect(artistMatchText(name)).toBe(name);
    },
  );

  it('leaves the lone punctuation out of stop words alone', () => {
    expect(artistMatchText('the &')).toBe('the');
  });

  // The every-field must clause keeps its own rule: its keyword fields would require `Will` and `A.`.
  it.each([
    ['Will Wilson', 'Wilson'],
    ['A. Carter', 'Carter'],
    ['Kenneth A. Schroeder', 'Kenneth Schroeder'],
    ['Master W A H', 'Master W H'],
    ['Pieter Bruegel (the Elder),', 'Pieter Bruegel (Elder)'],
  ])('leaves withoutStopWords reading %j its own way', (name, sent) => {
    expect(withoutStopWords(name)).toBe(sent);
  });

  it.each([
    ['repeated leading articles', (n: number) => 'the '.repeat(Math.ceil(n / 4))],
    ['repeated initials', (n: number) => 'A. '.repeat(Math.ceil(n / 3))],
    [
      'a name after a run of stop words',
      (n: number) => `${'Will of '.repeat(Math.ceil(n / 8))}Wilson`,
    ],
    [
      'one long word ending in punctuation',
      (n: number) => `${'a'.repeat(n / 2)}${'.'.repeat(n / 2)}x`,
    ],
    ['an unterminated phrase', (n: number) => `"${'the '.repeat(Math.ceil(n / 4))}`],
    ['noise words between words', (n: number) => 'a & '.repeat(Math.ceil(n / 4))],
    ['openers before stop words', (n: number) => '(the '.repeat(Math.ceil(n / 5))],
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(Math.ceil(n / 4))}\ny`],
    ['breaks throughout', (n: number) => '  \r\n'.repeat(Math.ceil(n / 4))],
  ])('runs in linear time on %s', cpuTest, (_name, make) => {
    expectLinearTime(make, artistMatchText);
  });
});

describe('artistCreditPattern', () => {
  it('keeps bare a on the entire credit, including when paired with and', () => {
    for (const [name, credit] of [
      ['Caron a Lille', 'Caron a Lille'],
      ['Caron a Lille and Sons', 'Caron a Lille & Sons'],
    ] as const) {
      const pattern = artistCreditPattern(name);
      expect(pattern).toBeDefined();
      const match = new RegExp(`^${pattern}$`);
      expect(match.test(credit)).toBe(true);
      expect(match.test(`${credit}, Architects`)).toBe(false);
      expect(match.test(`Maison ${credit}`)).toBe(false);
    }
  });

  it('leaves a trailing stop word to the analyzer', () => {
    expect(artistMatchText('Perkins and Will')).toBe('Perkins and');
    expect(artistCreditPattern('Perkins and Will')).toBeUndefined();
  });

  it.each([
    ['The Currier\tAND\nIves', '(The )?Currier,? (and|\\&),? Ives\\.?'],
    ['& Currier and Ives /', 'Currier,? (and|\\&),? Ives\\.?'],
    ['Currier / and Ives the', 'Currier,? (and|\\&),? Ives\\.?'],
    ['Currier and Ives &', 'Currier,? (and|\\&),? Ives\\.?'],
    ['Caron a Lille the', 'Caron,? a,? Lille\\.?'],
    ['Perkins and Will Partnership', 'Perkins,? (and|\\&),? Will,? Partnership\\.?'],
    [
      'Sackett & Wilhelms Litho. and Prt. Co.',
      'Sackett,? \\&,? Wilhelms,? Litho\\.,? (and|\\&),? Prt\\.,? Co\\.',
    ],
    ['Skidmore, Owings and Merrill', 'Skidmore,? Owings,? (and|\\&),? Merrill\\.?'],
    ['Morris and Co.', 'Morris,? (and|\\&),? Co\\.'],
    ['Caron a Lille', 'Caron,? a,? Lille\\.?'],
    ['A-B and (C.*)', 'A\\-B,? (and|\\&),? \\(C\\.\\*\\)\\.?'],
    [
      'Shreve, Crump and Low Department Store, Arts and Crafts Shop',
      'Shreve,? Crump,? (and|\\&),? Low,? Department,? Store,? Arts,? (and|\\&),? Crafts,? Shop\\.?',
    ],
  ])('keeps all words and punctuation variants for %j', (name, pattern) => {
    const expected = name.startsWith('Caron') ? pattern : `(.* )?${pattern}([ ,].*)?`;
    expect(artistCreditPattern(name)).toBe(expected);
  });

  it.each([
    ['Adler and Sullivan', 'Adler & Sullivan, Architects'],
    ['Baker and Record', 'Baker & Record, Photographers'],
    ['Kaufmann and Fabry', 'Kaufmann & Fabry Co.'],
    ['Ronan and Erwan Bouroullec', 'Ronan & Erwan Bouroullec Design'],
    ['Owings and Merrill', 'Skidmore, Owings & Merrill'],
    ['the Field AND Co', 'Marshall Field & Co. Craft Shop'],
    ['J. and L. Lobmeyr', 'J. & L. Lobmeyr'],
    ['Sackett and Wilhelms Litho. and Prt. Co.', 'Sackett & Wilhelms Litho. & Prt. Co.'],
    [
      'Shreve Crump and Low Department Store Arts and Crafts Shop',
      'Shreve, Crump & Low Department Store, Arts and Crafts Shop',
    ],
  ])('finds whole words of %j within the credit %j', (name, credit) => {
    const pattern = artistCreditPattern(name);
    expect(pattern).toBeDefined();
    expect(new RegExp(`^${pattern}$`, 'i').test(credit)).toBe(true);
  });

  it.each([
    ['Adler and Sulliva', 'Adler & Sullivan, Architects'],
    ['dler and Sullivan', 'Adler & Sullivan, Architects'],
    ['Adle and Sullivan', 'Adler & Sullivan, Architects'],
    ['Adler and Sullivan', 'Adler & Sullivans, Architects'],
    ['Adler and Sullivan', 'Sadler & Sullivan'],
    ['Claude and Monet', 'Claude Monet'],
    ['Pond and Pond', 'Clayton Pond'],
    ['Charles and Ray Eames', 'Charles Eames'],
    ['Charles and Ray Eames', 'Ray Eames'],
    ['A-B and (C.*)', 'A-B & Cxx'],
  ])('never widens %j to %j', (name, credit) => {
    const pattern = artistCreditPattern(name);
    expect(pattern).toBeDefined();
    expect(new RegExp(`^${pattern}$`, 'i').test(credit)).toBe(false);
  });

  it.each(['"Currier and Ives"', 'the and of', 'Caron A. Lille', 'A. Carter', 'Pond and'])(
    'leaves %j to the ordinary match',
    (name) => {
      expect(artistCreditPattern(name)).toBeUndefined();
    },
  );

  it.each([
    ['many conjunctions', (n: number) => 'X and '.repeat(Math.ceil(n / 6))],
    ['many initials', (n: number) => 'B A '.repeat(Math.ceil(n / 4))],
    ['an open quote', (n: number) => `"X and ${'('.repeat(n)}`],
    ['overlapping prefixes', (n: number) => ' andx'.repeat(Math.ceil(n / 5))],
    ['one long line ending in a break', (n: number) => `X and ${'.'.repeat(n)}\ny`],
    ['breaks throughout', (n: number) => `X a ${'  \r\n'.repeat(n / 4)}Y`],
  ])('runs in linear time on %s', cpuTest, (_name, make) => {
    expectLinearTime(make, artistCreditPattern);
  });
});

describe('classifyQuery', () => {
  it.each(['*', ' * ', '\t*\n'])('reads %j as matching every record', (query) => {
    expect(classifyQuery(query)).toBe('match_all');
  });

  it.each([
    '-*',
    '*~',
    '* *',
    '**',
    '"*"',
    '---',
    '|',
    '()',
    '+ | -',
    '* +',
    '+ *',
    '&',
    '* &',
    '...',
    '?',
    '/',
    '—',
    '×',
    '""',
    '"&"',
    chars(0x301),
    '',
  ])('reads %j as holding no term', (query) => {
    expect(classifyQuery(query)).toBe('no_terms');
  });

  it.each([
    '©',
    '®',
    '™',
    '★',
    '☆',
    '♪',
    '°',
    '№',
    '🎨',
    '½',
    '①',
    'Ⅻ',
    '北斎',
    'the',
    'the &',
    'the | a',
    'mone*',
    '-monet',
    'monet | *',
    '~2',
    '"Currier & Ives"',
    '"a"',
    `cafe${chars(0x301)}`,
    `the${chars(0xa0)}monet`,
  ])('reads %j as holding a term', (query) => {
    expect(classifyQuery(query)).toBe('terms');
  });

  it.each([
    ['(*)', 'no_terms'],
    ['(&),', 'no_terms'],
    ['( ) ,', 'no_terms'],
    ['-(*)', 'no_terms'],
    ['(monet),', 'terms'],
    ['(the)', 'terms'],
    [',(©)', 'terms'],
  ])('reads %j, words beside parentheses, as %s', (query, kind) => {
    expect(classifyQuery(query)).toBe(kind);
  });

  it.each(['-*', '*~', '* *', '&', '""', '& | *', '...'])(
    'leaves %j, a query withoutStopWords sends as typed, without a term',
    (query) => {
      expect(withoutStopWords(query)).toBe(query);
      expect(classifyQuery(query)).toBe('no_terms');
    },
  );

  it.each([
    ['a long run of noise ending in a letter', (n: number) => `${'&'.repeat(n)}x`],
    ['noise words between terms', (n: number) => 'a & '.repeat(Math.ceil(n / 4))],
    ['syntax words only', (n: number) => '| '.repeat(Math.ceil(n / 2))],
    ['combining marks only', (n: number) => chars(0x301).repeat(n)],
    ['many noise phrases', (n: number) => '"&" '.repeat(Math.ceil(n / 4))],
    ['openers before stop words, none closed', (n: number) => '(the '.repeat(Math.ceil(n / 5))],
    [
      'nested openers around a stop word',
      (n: number) => `${'('.repeat(n / 2)}the${')'.repeat(n / 2)}`,
    ],
    ['closers each followed by punctuation', (n: number) => 'x),'.repeat(Math.ceil(n / 3))],
    ['one unclosed opener before a long run', (n: number) => `(${'a'.repeat(n)}`],
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(Math.ceil(n / 4))}\ny`],
    ['breaks throughout', (n: number) => '  \r\n'.repeat(Math.ceil(n / 4))],
  ])('runs in linear time on %s', cpuTest, (_name, make) => {
    expectLinearTime(make, classifyQuery);
    expectLinearTime(make, withoutStopWords);
  });
});

describe('vocabularyFilterClause', () => {
  it('routes a department id to department_id', () => {
    expect(vocabularyFilterClause('department', 'PC-10')).toEqual({
      term: { department_id: 'PC-10' },
    });
  });

  it('routes an artwork type number to a numeric artwork_type_id', () => {
    expect(vocabularyFilterClause('artwork_type', '9')).toEqual({ term: { artwork_type_id: 9 } });
  });

  it.each([
    ['style', 'style_ids'],
    ['subject', 'subject_ids'],
    ['classification', 'classification_ids'],
  ] as const)('routes a TM id for %s to %s', (filter, field) => {
    expect(vocabularyFilterClause(filter, 'TM-123')).toEqual({ term: { [field]: 'TM-123' } });
  });

  it('routes a title to the keyword field, case-insensitively', () => {
    expect(vocabularyFilterClause('department', 'Prints and Drawings')).toEqual({
      term: {
        'department_title.keyword': { value: 'Prints and Drawings', case_insensitive: true },
      },
    });
    expect(vocabularyFilterClause('place_of_origin', 'France')).toEqual({
      term: { 'place_of_origin.keyword': { value: 'France', case_insensitive: true } },
    });
  });

  /** Values past 40 characters the index stores whole (probed against the live API). */
  it.each([
    ['department', 'department_title.keyword', 'Ryerson and Burnham Libraries Special Collections'],
    [
      'classification',
      'classification_titles.keyword',
      'personal grooming / hygiene / cosmetic container',
    ],
    ['subject', 'subject_titles.keyword', 'devil/satan/lucifer/beezelbub/mephistopheles'],
    [
      'place_of_origin',
      'place_of_origin.keyword',
      'confederated salish and kootenai tribes of the flathead reservation',
    ],
    ['style', 'style_titles.keyword', `${'x'.repeat(60)} style`],
    ['artwork_type', 'artwork_type_title.keyword', `${'x'.repeat(60)} type`],
    ['gallery', 'gallery_title.keyword', `${'x'.repeat(60)} gallery`],
  ] as const)('sends a long %s title whole to %s', (filter, field, value) => {
    expect(vocabularyFilterClause(filter, value)).toEqual({
      term: { [field]: { value, case_insensitive: true } },
    });
  });

  it('sends a title the museum stores at 40 characters exactly as listed', () => {
    expect(
      vocabularyFilterClause('classification', 'gelatin silver (developing-out-paper) pr'),
    ).toEqual({
      regexp: {
        'classification_titles.keyword': {
          value: 'gelatin silver \\(developing[-‐‑–—]out[-‐‑–—]paper\\) pr',
          case_insensitive: true,
        },
      },
    });
  });

  it('does not treat a mismatched id shape as an id', () => {
    expect(vocabularyFilterClause('artwork_type', 'TM-5')).toEqual({
      regexp: { 'artwork_type_title.keyword': { value: 'TM[-‐‑–—]5', case_insensitive: true } },
    });
    expect(vocabularyFilterClause('department', 'TM-5')).toEqual({
      regexp: { 'department_title.keyword': { value: 'TM[-‐‑–—]5', case_insensitive: true } },
    });
    expect(vocabularyFilterClause('style', 'PC-5')).toEqual({
      regexp: { 'style_titles.keyword': { value: 'PC[-‐‑–—]5', case_insensitive: true } },
    });
  });

  it('has no id route for place_of_origin or gallery', () => {
    expect(vocabularyFilterClause('place_of_origin', 'TM-5')).toEqual({
      term: { 'place_of_origin.keyword': { value: 'TM-5', case_insensitive: true } },
    });
    expect(vocabularyFilterClause('gallery', 'Gallery 240')).toEqual({
      term: { 'gallery_title.keyword': { value: 'Gallery 240', case_insensitive: true } },
    });
  });

  it('keeps the vocabulary field table aligned with the design', () => {
    expect(VOCABULARY_FIELDS).toEqual({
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
    });
  });

  it('makes every vocabulary a filter, in the field table order', () => {
    expect([...VOCABULARY_FILTERS]).toEqual(Object.keys(VOCABULARY_FIELDS));
  });

  /** Values the live API matched with `term`, each count equal to its lookup count. */
  it.each([
    ['material', 'material_titles.keyword', 'gold leaf'],
    ['material', 'material_titles.keyword', 'PAPER (FIBER PRODUCT)'],
    ['technique', 'technique_titles.keyword', 'weaving on loom with jacquard attachment'],
    ['theme', 'theme_titles.keyword', 'Women artists'],
    ['theme', 'theme_titles.keyword', 'contemporary works by bipoc artists, summer 2021'],
  ] as const)('routes a %s title to %s, case-insensitively', (filter, field, value) => {
    expect(vocabularyFilterClause(filter, value)).toEqual({
      term: { [field]: { value, case_insensitive: true } },
    });
  });

  it.each([
    ['material', 'material_titles.keyword'],
    ['technique', 'technique_titles.keyword'],
    ['theme', 'theme_titles.keyword'],
  ] as const)('has no id route for %s', (filter, field) => {
    expect(vocabularyFilterClause(filter, 'TM-2451')).toEqual({
      regexp: { [field]: { value: 'TM[-‐‑–—]2451', case_insensitive: true } },
    });
  });
});

/**
 * Stand-in for a Lucene `regexp` with `case_insensitive: true`: anchored, ASCII
 * letters folded, everything else exact. ASCII letters in the patterns under
 * test are always literal, never escaped or inside a class, so folding them in
 * the pattern changes no operator.
 */
const asciiLower = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());
const luceneMatches = (pattern: string, value: string) =>
  new RegExp(`^(?:${asciiLower(pattern)})$`).test(asciiLower(value));

/** The pattern of the `regexp` clause a filter sends; throws when it sends anything else. */
function regexpOf(filter: Parameters<typeof vocabularyFilterClause>[0], value: string): string {
  const clause = vocabularyFilterClause(filter, value) as {
    regexp?: Record<string, { case_insensitive: boolean; value: string }>;
  };
  const entry = clause.regexp && Object.values(clause.regexp)[0];
  if (!entry) throw new Error(`Expected a regexp clause, got ${JSON.stringify(clause)}`);
  expect(entry.case_insensitive).toBe(true);
  return entry.value;
}

/** Swaps the case of every letter that has one-character lower and upper forms. */
const swapCase = (text: string) =>
  [...text]
    .map((c) => {
      const lower = c.toLowerCase();
      const upper = c.toUpperCase();
      if (lower.length !== 1 || upper.length !== 1) return c;
      return c === lower ? upper : lower;
    })
    .join('');

describe('vocabularyFilterClause with non-ASCII cased letters', () => {
  /** Titles matched against the live API: the sent value, its pattern, and the value as the index stores it. */
  it.each([
    [
      'style',
      'style_titles.keyword',
      'WIENER WERKSTÄTTE',
      'WIENER WERKST[äÄ]TTE',
      'wiener werkstätte',
    ],
    ['subject', 'subject_titles.keyword', 'óthello', '[óÓ]thello', 'Óthello'],
    [
      'technique',
      'technique_titles.keyword',
      'APPLIQUÉ (TECHNIQUE)',
      'APPLIQU[éÉ] \\(TECHNIQUE\\)',
      'appliqué (technique)',
    ],
  ] as const)('sends %s %j as a regexp on %s', (filter, field, value, pattern, stored) => {
    expect(vocabularyFilterClause(filter, value)).toEqual({
      regexp: { [field]: { value: pattern, case_insensitive: true } },
    });
    expect(luceneMatches(pattern, stored)).toBe(true);
    expect(luceneMatches(pattern, value)).toBe(true);
  });

  it.each([
    'department',
    'artwork_type',
    'style',
    'subject',
    'classification',
    'material',
    'technique',
    'theme',
    'gallery',
  ] as const)('applies to the %s title filter', (filter) => {
    expect(vocabularyFilterClause(filter, 'Café')).toEqual({
      regexp: { [VOCABULARY_FIELDS[filter]]: { value: 'Caf[éÉ]', case_insensitive: true } },
    });
  });

  it('keeps term for place_of_origin, whose index folds case and accents', () => {
    expect(vocabularyFilterClause('place_of_origin', "Côte d'Ivoire")).toEqual({
      term: { 'place_of_origin.keyword': { value: "Côte d'Ivoire", case_insensitive: true } },
    });
  });

  it('routes an id ahead of any title rule', () => {
    expect(vocabularyFilterClause('style', 'TM-5')).toEqual({ term: { style_ids: 'TM-5' } });
  });

  it.each([
    ['ASCII only, with reserved characters', 'paper (fiber product)'],
    ['a sharp s, whose uppercase is two letters', 'Straße'],
    ['a dotted capital I, whose lowercase is two characters', 'İznik'],
    ['an uncased script', '漢字'],
    ['a lone combining mark', `x${chars(0x301)}`],
  ])('keeps the term clause byte for byte for a title with %s', (_name, value) => {
    expect(vocabularyFilterClause('subject', value)).toEqual({
      term: { 'subject_titles.keyword': { value, case_insensitive: true } },
    });
  });

  it('escapes every regexp-reserved character so each matches only itself', () => {
    const reserved = [
      '(',
      ')',
      '.',
      '+',
      '*',
      '?',
      '|',
      '[',
      ']',
      '{',
      '}',
      '"',
      '#',
      '@',
      '&',
      '~',
      '\\',
    ];
    for (const char of reserved) {
      const value = `é${char}x`;
      const pattern = regexpOf('style', value);
      expect(pattern).toBe(`[éÉ]\\${char}x`);
      expect(luceneMatches(pattern, value)).toBe(true);
      expect(luceneMatches(pattern, 'é_x')).toBe(false);
    }
    const all = `Été ${reserved.join('')} <a>-/',`;
    const pattern = regexpOf('subject', all);
    expect(luceneMatches(pattern, all)).toBe(true);
    expect(luceneMatches(pattern, swapCase(all))).toBe(true);
    expect(luceneMatches(pattern, all.replace('.', 'x'))).toBe(false);
    expect(luceneMatches(pattern, `${all}x`)).toBe(false);
  });

  it('escapes a trailing backslash', () => {
    const pattern = regexpOf('style', 'Été\\');
    expect(pattern).toBe('[éÉ]t[éÉ]\\\\');
    expect(luceneMatches(pattern, 'ÉTÉ\\')).toBe(true);
  });

  it('escapes a combining mark that follows a cased letter', () => {
    const value = `Ét${chars(0x301)}e`;
    const pattern = regexpOf('style', value);
    expect(pattern).toBe(`[éÉ]t\\${chars(0x301)}e`);
    expect(luceneMatches(pattern, value)).toBe(true);
  });

  it('pairs non-Latin cased letters', () => {
    const pattern = regexpOf('subject', 'Αθηνά');
    expect(pattern).toBe('[αΑ][θΘ][ηΗ][νΝ][άΆ]');
    expect(luceneMatches(pattern, 'ΑΘΗΝΆ')).toBe(true);
    expect(luceneMatches(pattern, 'αθηνά')).toBe(true);
  });

  it('keeps letters whose case mapping changes length literal beside paired ones', () => {
    expect(regexpOf('style', 'Äußere')).toBe('[äÄ]ußere');
    expect(luceneMatches(regexpOf('style', 'Äußere'), 'ÄUßERE')).toBe(true);
    expect(regexpOf('style', 'Öİ')).toBe('[öÖ]İ');
  });

  it('keeps a title-case letter in its own class, so the value as listed still matches', () => {
    const pattern = regexpOf('style', 'ǅemal');
    expect(pattern).toBe('[ǆǄǅ]emal');
    for (const value of ['ǅemal', 'ǆemal', 'ǄEMAL']) {
      expect(luceneMatches(pattern, value)).toBe(true);
    }
  });

  it('matches the value as listed and its case variants across stored titles', () => {
    const titles = [
      'wiener werkstätte',
      'Óthello',
      'appliqué (technique)',
      'faïence (composite material)',
      'Conté crayon (TM)',
      'chimú capac',
      'Contemporaine Littéraire',
      'Nōpiloa',
      'koryŏ',
      'papier-mâché',
      'Ελληνικά [σΣς] {1,2} a|b',
    ];
    for (const title of titles) {
      const pattern = regexpOf('subject', title);
      expect(luceneMatches(pattern, title)).toBe(true);
      expect(luceneMatches(pattern, title.toUpperCase())).toBe(true);
      expect(luceneMatches(pattern, swapCase(title))).toBe(true);
      expect(luceneMatches(pattern, `${title} `)).toBe(false);
    }
  });
});

describe('vocabulary typography', () => {
  it.each([
    ['technique', '3-d printing', '3[-‐‑–—]d printing'],
    [
      'theme',
      '2020–21 acquisitions by BIPOC artists',
      '2020[-‐‑–—]21 acquisitions by BIPOC artists',
    ],
    ['style', 'Post—Impressionism', 'Post[-‐‑–—]Impressionism'],
    ['subject', 'world’s fairs', "world['‘’]s fairs"],
  ] as const)('matches a whole %s title for %j', (filter, value, pattern) => {
    expect(regexpOf(filter, value)).toBe(pattern);
    expect(luceneMatches(pattern, value)).toBe(true);
    expect(luceneMatches(pattern, `Chicago ${value}`)).toBe(false);
    expect(luceneMatches(pattern, value.replace(/[-–—’]/u, ''))).toBe(false);
    expect(luceneMatches(pattern, value.replace(/[-–—’]/u, ' '))).toBe(false);
  });

  it.each(VOCABULARY_FILTERS)(
    'applies punctuation rules to %s, retaining place terms',
    (filter) => {
      for (const chars of ["'‘’", '-‐‑–—']) {
        for (const typed of chars) {
          const value = `É[${typed}.*]`;
          if (filter === 'place_of_origin') {
            expect(vocabularyFilterClause(filter, value)).toEqual({
              term: { 'place_of_origin.keyword': { value, case_insensitive: true } },
            });
            continue;
          }
          const pattern = regexpOf(filter, value);
          for (const stored of chars) {
            expect(luceneMatches(pattern, `é[${stored}.*]`)).toBe(true);
          }
          expect(luceneMatches(pattern, 'E[-.*]')).toBe(false);
          expect(luceneMatches(pattern, 'é[.*]')).toBe(false);
          expect(luceneMatches(pattern, 'é[ .*]')).toBe(false);
        }
      }
    },
  );
});

describe('containsPattern', () => {
  const matches = (text: string, value: string) =>
    new RegExp(`^${containsPattern(text)}$`).test(value);
  /** The class one ASCII letter compiles to. */
  const letterClass = (letter: string) => containsPattern(letter).slice(2, -2);

  it('compiles each ASCII letter to one class for both cases', () => {
    expect(containsPattern('impress')).toBe(containsPattern('IMPRESS'));
    expect(containsPattern('impress')).toBe(
      `.*${[...'impress'].map((letter) => letterClass(letter)).join('')}.*`,
    );
  });

  it('gives no two letters a shared character, so the include automaton stays the size of the text', () => {
    const owner = new Map<number, string>();
    for (const letter of "abcdefghijklmnopqrstuvwxyz-'") {
      const pattern = new RegExp(`^${letterClass(letter)}$`);
      for (let code = 0; code <= 0x2019; code++) {
        if (!pattern.test(String.fromCodePoint(code))) continue;
        expect(owner.get(code), `U+${code.toString(16)} in ${letter}`).toBeUndefined();
        owner.set(code, letter);
      }
    }
  });

  it('matches an ASCII letter and its accented forms, never another letter', () => {
    for (const value of ['e', 'E', 'é', 'È', 'ë', 'ě', 'ȩ', 'ẽ', 'Ệ']) {
      expect(matches('e', value)).toBe(true);
    }
    for (const value of ['a', 'á', 'ø', 'ß', 'æ', '×']) expect(matches('e', value)).toBe(false);
  });

  it('matches the substring anywhere, in any case', () => {
    for (const value of ['Impressionism', 'Post-Impressionism', 'American IMPRESSIONISM']) {
      expect(matches('impress', value)).toBe(true);
    }
    expect(matches('impress', 'Cubism')).toBe(false);
  });

  it('keeps digits literal and folds whitespace runs to one space', () => {
    expect(containsPattern('a 1')).toBe(`.*${letterClass('a')} 1.*`);
    expect(matches('gallery 2', 'Gallery 240')).toBe(true);
    expect(matches('gallery\t \n\u00a02', 'Gallery 240')).toBe(true);
    expect(matches('gallery\t 2', 'Gallery240')).toBe(false);
  });

  it.each(["'‘’", '-‐‑–—'])(
    'matches %j both ways alongside accents and literal operators',
    (chars) => {
      for (const typed of chars) {
        for (const stored of chars) {
          expect(matches(`é${typed}.*`, `abcE${stored}.*def`)).toBe(true);
        }
        expect(matches(`é${typed}.*`, 'abcE.*def')).toBe(false);
        expect(matches(`é${typed}.*`, 'abcE .*def')).toBe(false);
      }
    },
  );

  it('escapes every regex metacharacter', () => {
    expect(containsPattern('a.b')).toBe(`.*${letterClass('a')}\\.${letterClass('b')}.*`);
    for (const meta of [
      '.',
      '*',
      '+',
      '?',
      '(',
      ')',
      '[',
      ']',
      '{',
      '}',
      '|',
      '\\',
      '^',
      '$',
      '-',
      '/',
      '"',
      '#',
      '@',
      '&',
      '<',
      '>',
      '~',
    ]) {
      expect(containsPattern(meta)).toBe(meta === '-' ? '.*[-‐‑–—].*' : `.*\\${meta}.*`);
    }
  });

  it('does not let a metacharacter act as a regex operator', () => {
    expect(matches('a.b', 'axb')).toBe(false);
    expect(matches('a.b', 'a.b')).toBe(true);
    expect(matches('a|b', 'a')).toBe(false);
    expect(matches('a*', 'aaa')).toBe(false);
    expect(matches('(x)', '(x)')).toBe(true);
  });

  it('folds an accented Latin letter to its base letter and handles uncased scripts', () => {
    expect(containsPattern('é')).toBe(containsPattern('e'));
    expect(containsPattern('漢')).toBe('.*漢.*');
  });

  it('keeps a letter whose uppercase is longer literal', () => {
    expect(containsPattern('ß')).toBe('.*ß.*');
  });

  it('wraps an empty needle as match-anything', () => {
    expect(containsPattern('')).toBe('.*.*');
  });

  it.each([
    ['côte', 'cote'],
    ['Côte', 'cote'],
    [`co${chars(0x302)}te`, 'cote'],
    ['chimú', 'chimu'],
    ['APPLIQUÉ', 'applique'],
    ['Nōpiloa', 'nopiloa'],
    ['İznik', 'iznik'],
  ])('compiles %j and %j to one pattern', (accented, plain) => {
    expect(containsPattern(accented)).toBe(containsPattern(plain));
  });

  /** Each `contains` and the stored values it must find. */
  it.each([
    ['côte', ["cote d'ivoire"]],
    ['cote', ["cote d'ivoire"]],
    ['applique', ['appliqué (technique)', 'glass appliqué', 'reverse appliqué']],
    ['faience', ['faïence (composite material)', 'faïence']],
    ['conte crayon', ['Conté crayon (TM)', 'black conté crayon']],
    ['chimu', ['chimú', 'chimú capac']],
    ['litteraire', ['Contemporaine Littéraire']],
    ['nopiloa', ['Nōpiloa']],
    ['koryo', ['koryŏ']],
    ['istanbul', ['İstanbul']],
  ])('lets %j find values that differ only by accents or case', (text, values) => {
    for (const value of values) expect(matches(text, value)).toBe(true);
    expect(matches(text, 'Cubism')).toBe(false);
  });

  it('keeps marks on letters outside ASCII, so non-Latin input compiles as before', () => {
    expect(containsPattern('Αθηνά')).toBe('.*[αΑ][θΘ][ηΗ][νΝ][άΆ].*');
    expect(containsPattern('й')).toBe('.*[йЙ].*');
    expect(containsPattern('한국')).toBe('.*한국.*');
    expect(containsPattern('が')).toBe('.*が.*');
    expect(matches('Αθηνά', 'ΑΘΗΝΆ')).toBe(true);
    expect(matches('한국', '한국 미술')).toBe(true);
  });

  it('leaves a lone combining mark escaped, as before', () => {
    expect(containsPattern(chars(0x301))).toBe(`.*\\${chars(0x301)}.*`);
  });

  it('keeps metacharacters escaped beside folded letters', () => {
    expect(containsPattern('é(t)')).toBe(`.*${letterClass('e')}\\(${letterClass('t')}\\).*`);
    expect(matches('é(t)', 'É(T)')).toBe(true);
    expect(matches('é(t)', 'éxtx')).toBe(false);
  });
});

describe('pageInfo', () => {
  it('reports no more when the page reaches the total', () => {
    expect(pageInfo(0, 1, 10)).toEqual({ has_more: false, windowExhausted: false });
    expect(pageInfo(10, 1, 10)).toEqual({ has_more: false, windowExhausted: false });
    expect(pageInfo(25, 3, 10)).toEqual({ has_more: false, windowExhausted: false });
  });

  it('points at the next page while it stays inside the window', () => {
    expect(pageInfo(11, 1, 10)).toEqual({ has_more: true, next_page: 2, windowExhausted: false });
    expect(pageInfo(5000, 9, 100)).toEqual({
      has_more: true,
      next_page: 10,
      windowExhausted: false,
    });
  });

  it('flags the window as exhausted when the next page would start past it', () => {
    const info = pageInfo(5000, 10, 100);
    expect(info).toEqual({ has_more: true, windowExhausted: true });
    expect(info).not.toHaveProperty('next_page');
    expect(pageInfo(2000, 100, 10)).toEqual({ has_more: true, windowExhausted: true });
    expect(pageInfo(1001, 1000, 1)).toEqual({ has_more: true, windowExhausted: true });
  });

  it('allows the last page that ends exactly at the window edge', () => {
    expect(pageInfo(5000, 99, 10)).toEqual({
      has_more: true,
      next_page: 100,
      windowExhausted: false,
    });
    expect(pageInfo(5000, 999, 1)).toEqual({
      has_more: true,
      next_page: 1000,
      windowExhausted: false,
    });
  });

  it('is not exhausted when the total fits inside the window', () => {
    expect(pageInfo(1000, 10, 100)).toEqual({ has_more: false, windowExhausted: false });
  });

  it('reports has_more for a counts-only request whenever anything matched', () => {
    expect(pageInfo(0, 1, 0)).toEqual({ has_more: false, windowExhausted: false });
    const info = pageInfo(42, 1, 0);
    expect(info).toEqual({ has_more: true, windowExhausted: false });
    expect(info).not.toHaveProperty('next_page');
  });

  it('exposes the window constants', () => {
    expect(SEARCH_WINDOW).toBe(1000);
    expect(WINDOW_NOTICE).toBe(
      'Only the first 1,000 matches are reachable; narrow the search with filters to see the rest.',
    );
  });

  const NO_MORE = { has_more: false, windowExhausted: false };
  const EXHAUSTED = { has_more: true, windowExhausted: true };
  const nextPage = (next_page: number) => ({ has_more: true, next_page, windowExhausted: false });

  it.each([
    // limit 12: page 83 ends at match 996, page 84 crosses 1,000, page 85 starts past it.
    [995, 83, 12, NO_MORE],
    [995, 84, 12, NO_MORE],
    [995, 85, 12, NO_MORE],
    [996, 83, 12, NO_MORE],
    [996, 84, 12, NO_MORE],
    [996, 85, 12, NO_MORE],
    [998, 83, 12, nextPage(84)],
    [998, 84, 12, NO_MORE],
    [998, 85, 12, NO_MORE],
    [1000, 83, 12, nextPage(84)],
    [1000, 84, 12, NO_MORE],
    [1000, 85, 12, NO_MORE],
    [1001, 83, 12, nextPage(84)],
    [1001, 84, 12, EXHAUSTED],
    [1001, 85, 12, EXHAUSTED],
    [1005, 83, 12, nextPage(84)],
    [1005, 84, 12, EXHAUSTED],
    [1005, 85, 12, EXHAUSTED],
    [133_375, 83, 12, nextPage(84)],
    [133_375, 84, 12, EXHAUSTED],
    [133_375, 85, 12, EXHAUSTED],
    // limits that divide 1,000: no page crosses.
    [133_375, 99, 10, nextPage(100)],
    [133_375, 100, 10, EXHAUSTED],
    [133_375, 101, 10, EXHAUSTED],
    [1000, 99, 10, nextPage(100)],
    [1000, 100, 10, NO_MORE],
    [133_375, 10, 100, EXHAUSTED],
    [133_375, 11, 100, EXHAUSTED],
    [1000, 10, 100, NO_MORE],
    // limit 30: page 33 ends at match 990, page 34 crosses.
    [133_375, 33, 30, nextPage(34)],
    [133_375, 34, 30, EXHAUSTED],
    [990, 33, 30, NO_MORE],
    [991, 33, 30, nextPage(34)],
    [991, 34, 30, NO_MORE],
    // limit 0 counts only.
    [0, 1, 0, NO_MORE],
    [133_375, 1, 0, { has_more: true, windowExhausted: false }],
    [133_375, 1000, 0, { has_more: true, windowExhausted: false }],
  ])('of %i matches, page %i at limit %i', (total, page, limit, expected) => {
    expect(pageInfo(total, page, limit)).toEqual(expected);
  });
});

describe('pageWindow', () => {
  it.each([
    ['the first page', 1, 12, 'inside', 1, { page: 1, limit: 12 }],
    ['the last whole page', 83, 12, 'inside', 985, { page: 83, limit: 12 }],
    ['the page that crosses', 84, 12, 'crossing', 997, { from: 996, limit: 4 }],
    ['the page after it', 85, 12, 'beyond', 1009, { page: 85, limit: 12 }],
    ['a page that ends on match 1,000', 100, 10, 'inside', 991, { page: 100, limit: 10 }],
    ['a page that starts on match 1,001', 101, 10, 'beyond', 1001, { page: 101, limit: 10 }],
    ['a full page that ends on match 1,000', 10, 100, 'inside', 901, { page: 10, limit: 100 }],
    ['a full page past it', 11, 100, 'beyond', 1001, { page: 11, limit: 100 }],
    ['limit 30 on its last whole page', 33, 30, 'inside', 961, { page: 33, limit: 30 }],
    ['limit 30 across the edge', 34, 30, 'crossing', 991, { from: 990, limit: 10 }],
    ['limit 99 across the edge', 11, 99, 'crossing', 991, { from: 990, limit: 10 }],
    ['a page whose first match is 1,000', 38, 27, 'crossing', 1000, { from: 999, limit: 1 }],
    ['one row a page', 1000, 1, 'inside', 1000, { page: 1000, limit: 1 }],
    ['counts only', 1, 0, 'inside', 1, { page: 1, limit: 0 }],
    ['counts only on a deep page', 1000, 0, 'inside', 1, { page: 1000, limit: 0 }],
  ])('places %s', (_name, page, limit, position, firstMatch, request) => {
    expect(pageWindow(page, limit)).toEqual({ position, firstMatch, request });
  });
});

describe('windowNotices', () => {
  const SHORTENED =
    'Page 84 starts at match 997 and holds only the rows that remain inside the first 1,000 matches, so it is shorter than the limit of 12.';

  it('says the crossing page was shortened, and what to do when more matches exist', () => {
    expect(windowNotices(133_375, 84, 12)).toEqual([SHORTENED, WINDOW_NOTICE]);
    expect(windowNotices(1001, 84, 12)).toEqual([SHORTENED, WINDOW_NOTICE]);
  });

  it('says nothing on a crossing page that reaches the last match, short only because nothing is left', () => {
    expect(windowNotices(1000, 84, 12)).toEqual([]);
    expect(windowNotices(998, 84, 12)).toEqual([]);
  });

  it('keeps the window wording alone for a whole page that ends the window', () => {
    expect(windowNotices(5000, 10, 100)).toEqual([WINDOW_NOTICE]);
    expect(windowNotices(5000, 100, 10)).toEqual([WINDOW_NOTICE]);
  });

  it('says nothing inside the window', () => {
    expect(windowNotices(5000, 83, 12)).toEqual([]);
    expect(windowNotices(1000, 10, 100)).toEqual([]);
    expect(windowNotices(25, 3, 10)).toEqual([]);
    expect(windowNotices(5000, 1, 0)).toEqual([]);
  });
});
