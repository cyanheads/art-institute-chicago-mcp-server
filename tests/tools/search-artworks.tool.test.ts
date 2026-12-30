/**
 * @fileoverview Tests for the `artic_search_artworks` tool driven through a
 * real `AicService` over a fake `fetch`: input normalization and the request
 * it builds, the page and year-range guards, pagination and window caps,
 * zero-hit guidance, facets, row normalization, enrichment on the zero-result
 * and under-cap pages, upstream failure classes, and `format()` safety.
 * @module tests/tools/search-artworks.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchArtworks } from '@/mcp-server/tools/definitions/search-artworks.tool.js';
import { SEARCH_PREFERENCE } from '@/services/aic/aic-client.js';
import { disposeAicService } from '@/services/aic/aic-service.js';
import { VOCABULARY_FILTERS, WINDOW_NOTICE } from '@/services/aic/aic-text.js';
import {
  behindFirewall,
  emptyResponder,
  hangingResponder,
  jsonResponder,
  numberedSearch,
  POST_BODY_LIMIT,
  type Responder,
  scriptedFetch,
  searchBodyOf,
  searchCallOf,
  urlOfCall,
} from '../fixtures/aic-service-kit.js';
import {
  asLines,
  errorOf,
  fieldOf,
  HOSTILE_INLINE,
  HOSTILE_INLINE_RENDERED,
  HOSTILE_INLINE_TEXT,
  hasNoUnsafeCharacters,
  installAicService,
  MULTI_LINE_VALUES,
  recoveryFor,
  structuredOf,
  type ToolRun,
  textOf,
  UPSTREAM_FAILURES,
} from '../fixtures/aic-tool-kit.js';
import {
  ALT_IMAGE_ID,
  API_INVALID_LIMIT_BODY,
  API_INVALID_RESULTS_BODY,
  ARTWORK_LICENSE,
  artworkRecord,
  heaviestArtworkRows,
  IIIF_URL,
  IMAGE_ID,
  inCopyrightArtworkRecord,
  longestFacetAggregations,
  placeholderYearArtworkRecord,
  searchEnvelope,
  sparseArtworkRecord,
} from '../fixtures/aic-upstream.js';
import { bulletItem, markdownBlocks, markdownHtml, markdownText } from '../fixtures/markdown.js';

interface SearchRun {
  artworks: Record<string, unknown>[];
  cap: number;
  facets?: Record<string, unknown[]>;
  has_more: boolean;
  license_text: string;
  next_page?: number;
  notice?: string;
  page: number;
  shown: number;
  sort_applied: string;
  totalCount: number;
  truncated: boolean;
}

type FetchFake = ReturnType<typeof scriptedFetch>;

const FIELDS =
  'id,title,main_reference_number,fiscal_year,artist_display,artist_id,publishing_verification_level,date_display,date_start,date_end,medium_display,dimensions,artwork_type_title,department_title,place_of_origin,is_public_domain,is_on_view,gallery_title,image_id,thumbnail';

const PAGE_BOUND_RECOVERY =
  'Only the first 1,000 matches of a search are reachable. Narrow artic_search_artworks with filters such as department, artwork_type, or year_from, using values from artic_lookup_vocabulary, and start again at page 1.';
const YEAR_RANGE_RECOVERY =
  'Set year_from at or below year_to and acquired_from at or below acquired_to; use negative years for BCE, for example year_from -500.';
const DIMENSION_RANGE_RECOVERY =
  'Set height_from at or below height_to and width_from at or below width_to, in whole centimetres.';
const HEIGHT_EXCLUSION = 'Works with no structured height or diameter are excluded.';
const WIDTH_EXCLUSION = 'Works with no structured width or diameter are excluded.';
const BOTH_DIMENSIONS_EXCLUSION =
  'Works missing a structured height or width (with diameter counting when either is absent) are excluded.';
const ACQUIRED_EXCLUSION =
  'Works with no recorded acquisition fiscal year are excluded; list them with acquisition_year "unrecorded" and no acquired_from or acquired_to.';
const SHORTENED_84_OF_12 =
  'Page 84 starts at match 997 and holds only the rows that remain inside the first 1,000 matches, so it is shorter than the limit of 12.';

/** has_image: a primary image, an alternate image, or both. */
const HAS_IMAGE_CLAUSE = {
  bool: { should: [{ exists: { field: 'image_id' } }, { exists: { field: 'alt_image_ids' } }] },
};
const HAS_SOUND_CLAUSE = { exists: { field: 'sound_ids' } };

/**
 * A stored style title, precomposed (NFC) as every stored vocabulary value is,
 * its regexp, and the same title decomposed (NFD).
 */
const NFC_TITLE = 'wiener werkstätte';
const NFC_TITLE_PATTERN = 'wiener werkst[äÄ]tte';
const NFD_TITLE = NFC_TITLE.normalize('NFD');

afterEach(() => {
  disposeAicService();
  vi.useRealTimers();
});

const rows = (count: number, from = 1) =>
  Array.from({ length: count }, (_, index) => artworkRecord(from + index));

/** Installs a service whose every call answers `body`; returns the fetch fake. */
function serve(body: unknown): FetchFake {
  return installAicService(scriptedFetch(jsonResponder(body)));
}

const emptyResults = () => installAicService(scriptedFetch(emptyResponder));

const bodyOf = (fetchFake: FetchFake, call = 0) => searchBodyOf(urlOfCall(fetchFake, call));

const filtersOf = (fetchFake: FetchFake, call = 0): unknown[] => {
  const query = bodyOf(fetchFake, call).query as { bool?: { filter?: unknown[] } } | undefined;
  return query?.bool?.filter ?? [];
};

const search = (input: Record<string, unknown> = {}) =>
  runToolContract(searchArtworks, input as never);

/** Every text block of `content[]`: the `format()` rendering, then the enrichment trailer. */
const contentText = (result: ToolRun) =>
  result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');

// --- Request building ----------------------------------------------------------------

describe('artic_search_artworks request', () => {
  it('sends only paging and the field allowlist for an empty search', async () => {
    const fetchFake = emptyResults();
    const out = structuredOf<SearchRun>(await search());
    expect(bodyOf(fetchFake)).toEqual({
      page: 1,
      limit: 10,
      fields: FIELDS,
      preference: SEARCH_PREFERENCE,
    });
    expect(out.sort_applied).toBe('popularity');
  });

  it('matches query text through a must clause and keeps q for ranking', async () => {
    const fetchFake = emptyResults();
    const out = structuredOf<SearchRun>(await search({ query: '  water lilies  ' }));
    expect(bodyOf(fetchFake)).toMatchObject({
      q: 'water lilies',
      query: {
        bool: {
          must: [{ simple_query_string: { query: 'water lilies', default_operator: 'and' } }],
        },
      },
    });
    expect(out.sort_applied).toBe('relevance');
  });

  it('leaves stop words out of the must clause and keeps them in q', async () => {
    const fetchFake = emptyResults();
    await search({ query: 'A Sunday on La Grande Jatte' });
    expect(bodyOf(fetchFake)).toMatchObject({
      q: 'A Sunday on La Grande Jatte',
      query: {
        bool: {
          must: [
            { simple_query_string: { query: 'Sunday La Grande Jatte', default_operator: 'and' } },
          ],
        },
      },
    });
  });

  it.each([
    ['date_asc', 'asc'],
    ['date_desc', 'desc'],
  ] as const)(
    'sorts by start year for %s with missing years last, screening only placeholder years, and drops q',
    async (sort, order) => {
      const fetchFake = emptyResults();
      const out = structuredOf<SearchRun>(await search({ query: 'water', sort, has_image: true }));
      const body = bodyOf(fetchFake);
      expect(body).not.toHaveProperty('q');
      expect(body.sort).toEqual([{ date_start: { order, missing: '_last' } }]);
      expect(body.query).toEqual({
        bool: {
          must: [{ simple_query_string: { query: 'water', default_operator: 'and' } }],
          filter: [HAS_IMAGE_CLAUSE],
          must_not: [
            { range: { date_start: { lt: -8000 } } },
            { range: { date_start: { gt: 2100 } } },
          ],
        },
      });
      expect(out.sort_applied).toBe(sort);
    },
  );

  it('lists a date-sorted work with no start year, without years on either surface', async () => {
    serve(
      searchEnvelope(
        [
          artworkRecord(108798, {
            date_display: 'Ming Dynasty 1368–1644',
            date_start: null,
            date_end: null,
          }),
        ],
        1,
      ),
    );
    const result = await search({ query: 'Huntsman Horse Dogs', sort: 'date_desc' });
    const out = structuredOf<SearchRun>(result);
    expect(out).toMatchObject({ totalCount: 1, shown: 1, sort_applied: 'date_desc' });
    const [row] = out.artworks;
    expect(row).toMatchObject({ id: 108798, date_display: 'Ming Dynasty 1368–1644' });
    expect(row).not.toHaveProperty('date_start');
    expect(row).not.toHaveProperty('date_end');
    const text = textOf(result);
    expect(text).toContain('- **Date:** Ming Dynasty 1368–1644\n');
    expect(text).not.toMatch(/start \d|end \d/);
  });

  it.each([
    ['acquired_desc', 'desc'],
    ['acquired_asc', 'asc'],
  ] as const)(
    'sorts by acquisition fiscal year for %s with unrecorded years last, keeping the total',
    async (sort, order) => {
      const fetchFake = serve(searchEnvelope(rows(2), 133_165));
      const result = await search({ sort, limit: 2 });
      const out = structuredOf<SearchRun>(result);
      const body = bodyOf(fetchFake);
      expect(body).not.toHaveProperty('q');
      expect(body).not.toHaveProperty('query');
      expect(body.sort).toEqual([{ fiscal_year: { order, missing: '_last' } }]);
      expect(out).toMatchObject({ totalCount: 133_165, sort_applied: sort });
      expect(textOf(result)).toContain(`**Sort applied:** ${sort}`);
    },
  );

  it('ranges acquired_from and acquired_to on fiscal_year, ANDed with the other filters', async () => {
    const fetchFake = emptyResults();
    await search({ query: 'portrait', year_to: 1945, acquired_from: 1933, acquired_to: 1950 });
    expect(filtersOf(fetchFake)).toEqual([
      { range: { date_start: { lte: 1945 } } },
      { range: { date_start: { gte: -8000 } } },
      { range: { date_end: { lte: 2100 } } },
      { range: { fiscal_year: { gte: 1933, lte: 1950 } } },
    ]);
  });

  it('builds the same request from blank optional inputs as from none', async () => {
    const fetchFake = emptyResults();
    await search();
    const blank = Object.fromEntries(
      [
        'query',
        'artist',
        'artist_id',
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
        'year_from',
        'year_to',
        'acquired_from',
        'acquired_to',
        'height_from',
        'height_to',
        'width_from',
        'width_to',
        'facets',
        'sort',
      ].map((name, index) => [name, index % 2 === 0 ? '' : '   ']),
    );
    const blankFetch = installAicService(scriptedFetch(jsonResponder(searchEnvelope([], 0))));
    const result = await search(blank);
    expect(result.isError).toBeUndefined();
    expect(bodyOf(blankFetch)).toEqual(bodyOf(fetchFake));
    expect(structuredOf<SearchRun>(result).sort_applied).toBe('popularity');
  });

  it('reads numbers and booleans sent as strings as the values they spell', async () => {
    const page = searchEnvelope(rows(5, 6), 40);
    const spelledFetch = serve(page);
    const spelled = await search({
      artist_id: '36062',
      year_from: '-500',
      year_to: ' 1945 ',
      acquired_from: '1933',
      acquired_to: '1950',
      public_domain_only: 'true',
      on_view_only: ' true ',
      has_image: 'false',
      page: '2',
      limit: '5',
    });
    expect(bodyOf(spelledFetch)).toMatchObject({ page: 2, limit: 5 });
    expect(filtersOf(spelledFetch)).toEqual([
      { term: { artist_ids: 36062 } },
      { range: { date_end: { gte: -500 } } },
      { range: { date_start: { lte: 1945 } } },
      { range: { date_start: { gte: -8000 } } },
      { range: { date_end: { lte: 2100 } } },
      { range: { fiscal_year: { gte: 1933, lte: 1950 } } },
      { term: { is_public_domain: true } },
      { term: { is_on_view: true } },
    ]);
    serve(page);
    const typed = await search({
      artist_id: 36062,
      year_from: -500,
      year_to: 1945,
      acquired_from: 1933,
      acquired_to: 1950,
      public_domain_only: true,
      on_view_only: true,
      has_image: false,
      page: 2,
      limit: 5,
    });
    expect(structuredOf<SearchRun>(spelled)).toEqual(structuredOf<SearchRun>(typed));
    expect(contentText(spelled)).toBe(contentText(typed));
    expect(structuredOf<SearchRun>(spelled)).toMatchObject({ page: 2, cap: 5, shown: 5 });
  });

  it('keeps string inputs that look like numbers or booleans as text', async () => {
    const fetchFake = emptyResults();
    const result = await search({ query: '1942', artist: 'true', theme: '5', facets: 'style' });
    expect(result.isError).toBeUndefined();
    expect(bodyOf(fetchFake).query).toEqual({
      bool: {
        must: [{ simple_query_string: { query: '1942', default_operator: 'and' } }],
        filter: [
          { match: { artist_titles: { query: 'true', operator: 'and' } } },
          { term: { 'theme_titles.keyword': { value: '5', case_insensitive: true } } },
        ],
      },
    });
  });

  it.each([
    ['limit', '-1', 'Too small: expected number to be >=0'],
    ['artist_id', '0', 'Too small: expected number to be >0'],
    ['artist_id', '2.5', 'Invalid input: expected int, received number'],
    ['year_from', '-8001', 'Too small: expected number to be >=-8000'],
  ])('holds %s %j to the check its number fails', async (field, value, message) => {
    const fetchFake = emptyResults();
    const spelled = await search({ [field]: value });
    const error = errorOf(spelled);
    expect(error.data).toMatchObject({
      reason: 'invalid_arguments',
      issues: [{ path: [field], message }],
      recovery: { hint: `${field}: ${message}` },
    });
    expect(error).toEqual(errorOf(await search({ [field]: Number(value) })));
    expect(textOf(spelled)).toContain(`${field}: ${message}`);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it.each([
    ['department', 'pc-10', { term: { department_id: 'PC-10' } }],
    ['department', '  Pc-10 ', { term: { department_id: 'PC-10' } }],
    ['style', 'tm-5', { term: { style_ids: 'TM-5' } }],
    ['subject', 'tm-7', { term: { subject_ids: 'TM-7' } }],
    ['classification', 'Tm-9', { term: { classification_ids: 'TM-9' } }],
    ['artwork_type', '12', { term: { artwork_type_id: 12 } }],
    [
      'department',
      'Prints and Drawings',
      {
        term: {
          'department_title.keyword': { value: 'Prints and Drawings', case_insensitive: true },
        },
      },
    ],
    [
      'artwork_type',
      ' Painting ',
      { term: { 'artwork_type_title.keyword': { value: 'Painting', case_insensitive: true } } },
    ],
    [
      'place_of_origin',
      'France',
      { term: { 'place_of_origin.keyword': { value: 'France', case_insensitive: true } } },
    ],
    [
      'gallery',
      '240',
      { term: { 'gallery_title.keyword': { value: 'Gallery 240', case_insensitive: true } } },
    ],
    [
      'gallery',
      ' 211a ',
      { term: { 'gallery_title.keyword': { value: 'Gallery 211a', case_insensitive: true } } },
    ],
    [
      'gallery',
      'Gallery 240',
      { term: { 'gallery_title.keyword': { value: 'Gallery 240', case_insensitive: true } } },
    ],
    [
      'department',
      'Ryerson and Burnham Libraries Special Collections',
      {
        term: {
          'department_title.keyword': {
            value: 'Ryerson and Burnham Libraries Special Collections',
            case_insensitive: true,
          },
        },
      },
    ],
    [
      'material',
      ' gold leaf ',
      { term: { 'material_titles.keyword': { value: 'gold leaf', case_insensitive: true } } },
    ],
    [
      'technique',
      'weaving on loom with jacquard attachment',
      {
        term: {
          'technique_titles.keyword': {
            value: 'weaving on loom with jacquard attachment',
            case_insensitive: true,
          },
        },
      },
    ],
    [
      'theme',
      'Women artists',
      { term: { 'theme_titles.keyword': { value: 'Women artists', case_insensitive: true } } },
    ],
    [
      'material',
      'tm-2451',
      { regexp: { 'material_titles.keyword': { value: 'TM[-‐‑–—]2451', case_insensitive: true } } },
    ],
    [
      'style',
      'WIENER WERKSTÄTTE',
      {
        regexp: {
          'style_titles.keyword': { value: 'WIENER WERKST[äÄ]TTE', case_insensitive: true },
        },
      },
    ],
    [
      'technique',
      'APPLIQUÉ (TECHNIQUE)',
      {
        regexp: {
          'technique_titles.keyword': {
            value: 'APPLIQU[éÉ] \\(TECHNIQUE\\)',
            case_insensitive: true,
          },
        },
      },
    ],
    [
      'place_of_origin',
      "Côte d'Ivoire",
      { term: { 'place_of_origin.keyword': { value: "Côte d'Ivoire", case_insensitive: true } } },
    ],
  ])('routes %s %j through the schema to %j', async (name, value, clause) => {
    const fetchFake = emptyResults();
    await search({ [name]: value });
    expect(filtersOf(fetchFake)).toEqual([clause]);
  });

  it('sends an all-ASCII filter set exactly as before the accent-aware routing', async () => {
    const fetchFake = emptyResults();
    await search({
      query: 'lilies',
      department: 'Prints and Drawings',
      artwork_type: 'Print',
      style: 'Impressionism',
      subject: 'landscapes',
      classification: 'etching',
      place_of_origin: 'france',
      gallery: '240',
      public_domain_only: true,
    });
    const title = (field: string, value: string) => ({
      term: { [field]: { value, case_insensitive: true } },
    });
    const expected = {
      q: 'lilies',
      query: {
        bool: {
          must: [{ simple_query_string: { query: 'lilies', default_operator: 'and' } }],
          filter: [
            title('department_title.keyword', 'Prints and Drawings'),
            title('artwork_type_title.keyword', 'Print'),
            title('style_titles.keyword', 'Impressionism'),
            title('subject_titles.keyword', 'landscapes'),
            title('classification_titles.keyword', 'etching'),
            title('place_of_origin.keyword', 'france'),
            title('gallery_title.keyword', 'Gallery 240'),
            { term: { is_public_domain: true } },
          ],
        },
      },
      page: 1,
      limit: 10,
      fields: FIELDS,
      preference: SEARCH_PREFERENCE,
    };
    expect(new URL(urlOfCall(fetchFake)).searchParams.get('params')).toBe(JSON.stringify(expected));
  });

  it('sends a composed (NFC) accented title byte for byte as its regexp clause', async () => {
    const fetchFake = emptyResults();
    await search({ style: NFC_TITLE });
    const expected = {
      query: {
        bool: {
          filter: [
            {
              regexp: {
                'style_titles.keyword': { value: NFC_TITLE_PATTERN, case_insensitive: true },
              },
            },
          ],
        },
      },
      page: 1,
      limit: 10,
      fields: FIELDS,
      preference: SEARCH_PREFERENCE,
    };
    expect(new URL(urlOfCall(fetchFake)).searchParams.get('params')).toBe(JSON.stringify(expected));
  });

  it('composes every vocabulary filter value to NFC in the input schema', () => {
    expect(NFD_TITLE).toBe(`wiener werksta${String.fromCodePoint(0x308)}tte`);
    const parsed = searchArtworks.input.parse(
      Object.fromEntries(VOCABULARY_FILTERS.map((name) => [name, NFD_TITLE])),
    );
    for (const name of VOCABULARY_FILTERS) expect(parsed[name]).toBe(NFC_TITLE);
  });

  it.each(VOCABULARY_FILTERS)(
    'sends a decomposed (NFD) %s title byte for byte as its composed twin',
    async (name) => {
      const nfcFetch = emptyResults();
      await search({ [name]: NFC_TITLE });
      const nfdFetch = emptyResults();
      await search({ [name]: NFD_TITLE });
      expect(urlOfCall(nfdFetch)).toBe(urlOfCall(nfcFetch));
      expect(JSON.stringify(filtersOf(nfdFetch))).not.toMatch(/\p{M}/u);
    },
  );

  it('finds a decomposed (NFD) style title on both surfaces', async () => {
    /** Answers like the index, which stores the title composed: only its regexp matches. */
    const storedTitle: Responder = (url, init) =>
      jsonResponder(
        JSON.stringify(searchBodyOf(url)).includes(NFC_TITLE_PATTERN)
          ? searchEnvelope(rows(2), 21)
          : searchEnvelope([], 0),
      )(url, init);
    installAicService(scriptedFetch(storedTitle));
    const result = await search({ style: NFD_TITLE, limit: 2 });
    const out = structuredOf<SearchRun>(result);
    expect(out).toMatchObject({ totalCount: 21, shown: 2, has_more: true, next_page: 2 });
    const text = textOf(result);
    expect(text).toContain('# Artworks (2 on this page)');
    for (const artwork of out.artworks) expect(text).toContain(`(id ${artwork.id})`);
    expect(text).toContain('**Next page:** 2');
    expect(contentText(result)).toContain('More matches: call again with page 2.');
    expect(contentText(result)).not.toContain('No artworks matched.');
  });

  it('finds decomposed (NFD) query and artist text on both surfaces', async () => {
    const chars = (...codePoints: number[]) => String.fromCodePoint(...codePoints);
    const nfcQuery = `caf${chars(0xe9)}`;
    const nfcArtist = `G${chars(0xe9)}r${chars(0xf4)}me`;
    /** Answers like the index, which stores text composed and composes nothing: a combining mark matches nothing. */
    const storedText: Responder = (url, init) =>
      jsonResponder(
        /\p{M}/u.test(JSON.stringify(searchBodyOf(url)))
          ? searchEnvelope([], 0)
          : searchEnvelope(rows(2), 128),
      )(url, init);
    const fetchFake = installAicService(scriptedFetch(storedText));
    const result = await search({
      query: `cafe${chars(0x301)}`,
      artist: `Ge${chars(0x301)}ro${chars(0x302)}me`,
      limit: 2,
    });
    expect(bodyOf(fetchFake)).toMatchObject({
      q: nfcQuery,
      query: {
        bool: {
          must: [{ simple_query_string: { query: nfcQuery, default_operator: 'and' } }],
          filter: [{ match: { artist_titles: { query: nfcArtist, operator: 'and' } } }],
        },
      },
    });
    const out = structuredOf<SearchRun>(result);
    expect(out).toMatchObject({ totalCount: 128, shown: 2, has_more: true, next_page: 2 });
    const text = textOf(result);
    expect(text).toContain('# Artworks (2 on this page)');
    for (const artwork of out.artworks) expect(text).toContain(`(id ${artwork.id})`);
    expect(text).toContain('**Next page:** 2');
    expect(contentText(result)).toContain('More matches: call again with page 2.');
    expect(contentText(result)).not.toContain('No artworks matched.');
  });

  it('ANDs every vocabulary filter in the field table order', async () => {
    const fetchFake = emptyResults();
    await search({
      gallery: '240',
      place_of_origin: 'france',
      theme: 'Women artists',
      technique: 'appliqué (technique)',
      material: 'ink',
      classification: 'etching',
      subject: 'Óthello',
      style: 'Impressionism',
      artwork_type: 'Print',
      department: 'Prints and Drawings',
    });
    const fields = (filtersOf(fetchFake) as Record<string, Record<string, unknown>>[]).map(
      (clause) => Object.keys(Object.values(clause)[0] ?? {})[0],
    );
    expect(fields).toEqual([
      'department_title.keyword',
      'artwork_type_title.keyword',
      'style_titles.keyword',
      'subject_titles.keyword',
      'classification_titles.keyword',
      'material_titles.keyword',
      'technique_titles.keyword',
      'theme_titles.keyword',
      'place_of_origin.keyword',
      'gallery_title.keyword',
    ]);
    expect(filtersOf(fetchFake)).toContainEqual({
      regexp: { 'subject_titles.keyword': { value: '[óÓ]thello', case_insensitive: true } },
    });
    expect(filtersOf(fetchFake)).toContainEqual({
      regexp: {
        'technique_titles.keyword': {
          value: 'appliqu[éÉ] \\(technique\\)',
          case_insensitive: true,
        },
      },
    });
  });

  it('returns a material-filtered page on both surfaces', async () => {
    serve(searchEnvelope(rows(2), 78));
    const result = await search({ material: 'gold leaf', limit: 2 });
    const out = structuredOf<SearchRun>(result);
    expect(out).toMatchObject({ totalCount: 78, shown: 2, has_more: true, next_page: 2 });
    const text = textOf(result);
    expect(text).toContain('# Artworks (2 on this page)');
    for (const artwork of out.artworks) expect(text).toContain(`(id ${artwork.id})`);
    expect(text).toContain('**Next page:** 2');
    expect(contentText(result)).toContain('More matches: call again with page 2.');
  });

  it('reaches the id route for a lower-case pc- department input', async () => {
    const fetchFake = emptyResults();
    await search({ department: 'pc-10' });
    const [clause] = filtersOf(fetchFake) as { term: Record<string, unknown> }[];
    expect(clause?.term).toEqual({ department_id: 'PC-10' });
    expect(JSON.stringify(clause)).not.toContain('pc-10');
  });

  it('filters artist by name and by id', async () => {
    const fetchFake = emptyResults();
    await search({ artist: ' Test Artist ', artist_id: 900 });
    expect(filtersOf(fetchFake)).toEqual([
      { match: { artist_titles: { query: 'Test Artist', operator: 'and' } } },
      { term: { artist_ids: 900 } },
    ]);
  });

  it.each(['---', '!!!', '&', '×', '""', '\u0301', '*', '$', ' - * ', '()'])(
    'refuses artist %j on both surfaces without consulting the museum',
    async (artist) => {
      const fetchFake = emptyResults();
      const result = await search({ artist, query: artist === '---' ? undefined : 'landscape' });
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({
        reason: 'artist_without_terms',
        retryable: false,
        recovery: {
          hint: 'Enter an artist or culture name, such as Claude Monet, or omit artist.',
        },
      });
      const text = markdownText(textOf(result));
      expect(text).toContain('artist_without_terms');
      expect(text).toContain(
        'Enter an artist or culture name, such as Claude Monet, or omit artist.',
      );
      expect(text).not.toContain('No artworks matched');
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it('validates query before artist and reserves match-all for query', async () => {
    const fetchFake = emptyResults();
    expect(errorOf(await search({ query: '---', artist: '*' })).data.reason).toBe(
      'query_without_terms',
    );
    expect(errorOf(await search({ query: '*', artist: '*' })).data.reason).toBe(
      'artist_without_terms',
    );
    expect(fetchFake).not.toHaveBeenCalled();
    expect(
      searchArtworks.errors?.find((entry) => entry.reason === 'artist_without_terms'),
    ).toMatchObject({
      severity: 'notice',
      retryable: false,
    });
  });

  it.each([
    ['stop words alone', 'The', 'The'],
    ['two stop words alone', 'of the', 'of the'],
    ['initials alone', 'I A', 'I A'],
    ['digits', '1950', '1950'],
    ['non-Latin letters', '王', '王'],
    ['a star', '★', '★'],
    ['a copyright symbol', '©', '©'],
    ['an emoji', '🌸', '🌸'],
    ['stop words alone, led by one the index requires', 'Will the', 'Will the'],
    ['a quoted name', '"the Monet"', '"the Monet"'],
    ['a quoted conjunction', '"Pond and Pond"', '"Pond and Pond"'],
    // A match clause reads no parentheses, so a word beside one is the word the credit holds.
    [
      'a stop word beside a parenthesis',
      'Pieter Bruegel (the Elder),',
      'Pieter Bruegel (the Elder),',
    ],
  ])('sends an artist of %s as typed', async (_name, artist, sent) => {
    const fetchFake = emptyResults();
    await search({ artist });
    expect(filtersOf(fetchFake)).toEqual([
      { match: { artist_titles: { query: sent, operator: 'and' } } },
    ]);
  });

  /**
   * The analyzer requires leading and inner stop words but ignores a trailing one.
   * Keep words identifying a credit (Will, an initial A, an inner and), while a
   * leading article would prevent `the Monet` from matching Monet's works.
   */
  it.each([
    ['a leading article', 'the Monet', 'Monet'],
    ['a leading article in a firm', 'The Tiffany Studios', 'Tiffany Studios'],
    ['a stop word inside the name', 'Claude the Monet', 'Claude Monet'],
    ['a credited stop word', 'Master of Palanquinos', 'Master Palanquinos'],
    ['a trailing stop word', 'Monet the', 'Monet'],
    ['a trailing conjunction', 'Monet and', 'Monet'],
    ['punctuation standing alone', 'Currier & Ives', 'Currier Ives'],
  ])('leaves %s out of the artist match', async (_name, artist, sent) => {
    const fetchFake = emptyResults();
    await search({ artist });
    expect(filtersOf(fetchFake)).toEqual([
      { match: { artist_titles: { query: sent, operator: 'and' } } },
    ]);
  });

  it.each([
    ['a leading Will', 'Will Wilson'],
    ['a leading initial A.', 'A. Carter'],
    ['a middle initial A.', 'Kenneth A. Schroeder'],
  ])('keeps %s in the artist match', async (_name, artist) => {
    const fetchFake = emptyResults();
    await search({ artist });
    expect(filtersOf(fetchFake)).toEqual([
      { match: { artist_titles: { query: artist, operator: 'and' } } },
    ]);
  });

  it.each([
    ['Pond and Pond', '(.* )?Pond,? (and|\\&),? Pond\\.?([ ,].*)?'],
    ['Currier AND Ives', '(.* )?Currier,? (and|\\&),? Ives\\.?([ ,].*)?'],
    ['Caron a Lille', 'Caron,? a,? Lille\\.?'],
    ['Master W A H', 'Master,? W,? A,? H\\.?'],
  ])('keeps every word of %s and checks the credit boundaries', async (artist, value) => {
    const fetchFake = emptyResults();
    const result = await search({ artist, artist_id: 36231, limit: 0 });
    expect(filtersOf(fetchFake)).toEqual([
      {
        bool: {
          should: [
            { match: { artist_titles: { query: artist, operator: 'and' } } },
            { regexp: { 'artist_titles.keyword': { value, case_insensitive: true } } },
          ],
        },
      },
      { term: { artist_ids: 36231 } },
    ]);
    expect(fetchFake).toHaveBeenCalledTimes(1);
    expect(structuredOf<SearchRun>(result)).toMatchObject({ totalCount: 0, artworks: [] });
    expect(contentText(result)).toContain('No artworks matched');
  });

  it('combines a longer firm credit, typography variants and an ID without splitting the search', async () => {
    const fetchFake = serve(searchEnvelope([artworkRecord(156538)], 67));
    const result = await search({
      artist: 'Adler and Sullivan',
      query: '*',
      style: 'Cafe\u0301–ART',
      subject: 'world’s\t fairs',
      gallery: 'Gallery\u00a0 240',
      classification: 'tm-5',
      place_of_origin: 'Côte   d’Ivoire',
      limit: 1,
    });
    expect(filtersOf(fetchFake)).toEqual([
      {
        bool: {
          should: [
            { match: { artist_titles: { query: 'Adler and Sullivan', operator: 'and' } } },
            {
              regexp: {
                'artist_titles.keyword': {
                  value: '(.* )?Adler,? (and|\\&),? Sullivan\\.?([ ,].*)?',
                  case_insensitive: true,
                },
              },
            },
          ],
        },
      },
      {
        regexp: { 'style_titles.keyword': { value: 'Caf[éÉ][-‐‑–—]ART', case_insensitive: true } },
      },
      {
        regexp: {
          'subject_titles.keyword': { value: "world['‘’]s fairs", case_insensitive: true },
        },
      },
      { term: { classification_ids: 'TM-5' } },
      { term: { 'place_of_origin.keyword': { value: 'Côte d’Ivoire', case_insensitive: true } } },
      { term: { 'gallery_title.keyword': { value: 'Gallery 240', case_insensitive: true } } },
    ]);
    expect(structuredOf<SearchRun>(result)).toMatchObject({ totalCount: 67, next_page: 2 });
    expect(contentText(result)).toContain('(id 156538)');
    expect(contentText(result)).not.toContain('one partner');
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });

  it('keeps a credit alternate at the page cap alongside a required query word', async () => {
    const fetchFake = installAicService(scriptedFetch(numberedSearch(113, artworkRecord)));
    const result = await search({ artist: 'Morris and Co', query: 'morris+the', limit: 100 });
    expect(bodyOf(fetchFake)).toMatchObject({
      query: {
        bool: {
          must: [{ simple_query_string: { query: 'morris' } }],
          filter: [
            {
              bool: {
                should: [
                  { match: { artist_titles: { query: 'Morris and Co' } } },
                  {
                    regexp: {
                      'artist_titles.keyword': {
                        value: '(.* )?Morris,? (and|\\&),? Co\\.?([ ,].*)?',
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    });
    expect(structuredOf<SearchRun>(result)).toMatchObject({ shown: 100, next_page: 2 });
    expect(contentText(result)).toContain('**Next page:** 2');
  });

  it('retains the artist facet past the last Pond and Pond match without widening the filter', async () => {
    const fetchFake = serve(
      searchEnvelope([], 2, {
        aggregations: {
          artist: {
            buckets: [{ key: 20788, doc_count: 2, label: { hits: { hits: [] } } }],
            sum_other_doc_count: 0,
          },
        },
      }),
    );
    const result = await search({
      artist: 'Pond and Pond',
      page: 2,
      limit: 10,
      facets: ['artist'],
    });
    expect(fetchFake).toHaveBeenCalledTimes(1);
    expect(filtersOf(fetchFake)).toHaveProperty(
      '0.bool.should.0.match.artist_titles.query',
      'Pond and Pond',
    );
    expect(structuredOf<SearchRun>(result)).toMatchObject({
      totalCount: 2,
      artworks: [],
      facets: { artist: [{ artist_id: 20788, count: 2 }] },
    });
    expect(contentText(result)).toContain('past the last match');
    expect(contentText(result)).toContain('20788');
  });

  it('adds overlap ranges plus the placeholder-year bounds for a year span', async () => {
    const fetchFake = emptyResults();
    await search({ year_from: -500, year_to: 1500 });
    expect(filtersOf(fetchFake)).toEqual([
      { range: { date_end: { gte: -500 } } },
      { range: { date_start: { lte: 1500 } } },
      { range: { date_start: { gte: -8000 } } },
      { range: { date_end: { lte: 2100 } } },
    ]);
  });

  it('accepts one open end and an equal from and to', async () => {
    const fetchFake = installAicService(
      scriptedFetch(jsonResponder(searchEnvelope([], 0)), jsonResponder(searchEnvelope([], 0))),
    );
    expect((await search({ year_to: 1500 })).isError).toBeUndefined();
    expect((await search({ year_from: 1900, year_to: 1900 })).isError).toBeUndefined();
    expect(filtersOf(fetchFake, 0)).toEqual([
      { range: { date_start: { lte: 1500 } } },
      { range: { date_start: { gte: -8000 } } },
      { range: { date_end: { lte: 2100 } } },
    ]);
    expect(filtersOf(fetchFake, 1)).toContainEqual({ range: { date_end: { gte: 1900 } } });
    expect(filtersOf(fetchFake, 1)).toContainEqual({ range: { date_start: { lte: 1900 } } });
  });

  it('adds one clause per scope flag', async () => {
    const fetchFake = emptyResults();
    await search({
      public_domain_only: true,
      on_view_only: true,
      has_image: true,
      has_sound: true,
    });
    expect(filtersOf(fetchFake)).toEqual([
      { term: { is_public_domain: true } },
      { term: { is_on_view: true } },
      HAS_IMAGE_CLAUSE,
      HAS_SOUND_CLAUSE,
    ]);
  });

  it.each([
    ['has_image', HAS_IMAGE_CLAUSE],
    ['has_sound', HAS_SOUND_CLAUSE],
  ] as const)(
    'applies %s in the filter beside facets and paging, read from "true" and "false" strings',
    async (flag, clause) => {
      const bodyFor = async (value?: unknown) => {
        const fetchFake = emptyResults();
        await search({
          ...(value === undefined ? {} : { [flag]: value }),
          facets: 'gallery',
          page: 2,
          limit: 1,
        });
        return bodyOf(fetchFake);
      };
      const set = await bodyFor(' true ');
      // One request body: the clause scopes the hits, the page, and the aggregation alike.
      expect(set).toEqual({
        page: 2,
        limit: 1,
        fields: FIELDS,
        preference: SEARCH_PREFERENCE,
        query: { bool: { filter: [clause] } },
        aggs: { gallery: { terms: { field: 'gallery_title.keyword', size: 15 } } },
      });
      expect(await bodyFor(true)).toEqual(set);
      // False, blank, or omitted: no condition, and the same request as without the flag.
      const omitted = await bodyFor();
      expect(omitted).not.toHaveProperty('query');
      for (const unset of ['false', false, '', '  ']) expect(await bodyFor(unset)).toEqual(omitted);
    },
  );

  it.each([
    ['an array', ['department', 'style']],
    ['a comma string', 'department,style'],
    ['a comma string with spaces, blanks, and duplicates', ' department , ,style,department '],
  ])('requests facet aggregations from %s', async (_name, facets) => {
    const fetchFake = emptyResults();
    await search({ facets });
    expect(bodyOf(fetchFake).aggs).toEqual({
      department: { terms: { field: 'department_title.keyword', size: 15 } },
      style: { terms: { field: 'style_titles.keyword', size: 15 } },
    });
  });

  it('keys the artist facet on the id and labels it with a one-hit top_hits', async () => {
    const fetchFake = emptyResults();
    await search({ facets: ['artist'] });
    expect(bodyOf(fetchFake).aggs).toEqual({
      artist: {
        terms: { field: 'artist_ids', size: 15 },
        aggs: { label: { top_hits: { size: 1, _source: ['artist_ids', 'artist_titles'] } } },
      },
    });
  });

  it.each([
    ['an array', ['gallery', 'material', 'technique', 'theme']],
    ['a comma string', ' gallery,material , technique,theme,gallery '],
  ])(
    'requests the gallery, material, technique, and theme facets from %s',
    async (_name, facets) => {
      const fetchFake = emptyResults();
      const result = await search({ facets, on_view_only: true });
      expect(result.isError).toBeUndefined();
      expect(bodyOf(fetchFake).aggs).toEqual({
        gallery: { terms: { field: 'gallery_title.keyword', size: 15 } },
        material: { terms: { field: 'material_titles.keyword', size: 15 } },
        technique: { terms: { field: 'technique_titles.keyword', size: 15 } },
        theme: { terms: { field: 'theme_titles.keyword', size: 15 } },
      });
      expect(filtersOf(fetchFake)).toEqual([{ term: { is_on_view: true } }]);
    },
  );

  it('accepts all eleven facets in one call and omits aggs when none are requested', async () => {
    const fetchFake = installAicService(scriptedFetch(emptyResponder));
    const all = await search({
      facets:
        'department,artwork_type,style,subject,classification,material,technique,theme,place_of_origin,gallery,artist',
    });
    await search({ facets: [] });
    expect(all.isError).toBeUndefined();
    expect(Object.keys(bodyOf(fetchFake, 0).aggs as object)).toEqual([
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
      'artist',
    ]);
    expect(Object.keys(structuredOf<SearchRun>(all).facets ?? {})).toHaveLength(11);
    expect(bodyOf(fetchFake, 1)).not.toHaveProperty('aggs');
  });
});

describe('artic_search_artworks acquisition_year', () => {
  it.each(['', '   '])('treats a blank %j as an omitted filter', async (acquisition_year) => {
    const fetchFake = emptyResults();
    expect((await search({ acquisition_year })).isError).toBeUndefined();
    expect(bodyOf(fetchFake)).toEqual({
      page: 1,
      limit: 10,
      fields: FIELDS,
      preference: SEARCH_PREFERENCE,
    });
  });

  it.each([
    { acquired_from: 1933 },
    { acquired_to: 1945 },
    { acquired_from: 1933, acquired_to: 1945 },
  ])('rejects unrecorded with %j before I/O and explains both alternatives', async (bounds) => {
    const fetchFake = emptyResults();
    const result = await search({ acquisition_year: 'unrecorded', ...bounds });
    const error = errorOf(result);
    const hint =
      'Remove acquired_from and acquired_to to find works with no recorded acquisition year, or omit acquisition_year to search by range.';
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('conflicting_acquisition_year');
    expect(error.data.recovery?.hint).toBe(hint);
    expect(contentText(result)).toContain(hint);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it.each([
    [
      { acquisition_year: 'recorded' },
      'Drop acquisition_year "recorded" to include works without a recorded acquisition year.',
    ],
    [
      { acquisition_year: 'unrecorded' },
      'Drop acquisition_year "unrecorded" to include works with a recorded acquisition year.',
    ],
    [{ acquisition_year: 'recorded', acquired_to: 1945 }, ACQUIRED_EXCLUSION],
  ] as const)('gives actionable zero-hit guidance for %j', async (input, hint) => {
    emptyResults();
    const result = await search({ ...input, limit: 0 });
    expect(structuredOf<SearchRun>(result).notice).toBe(`No artworks matched. ${hint}`);
    expect(contentText(result)).toContain(hint);
  });

  it('counts matches with recorded years inside a range and reports how to include missing years', async () => {
    const fetchFake = serve(
      searchEnvelope([], 2, {
        aggregations: {
          department: { buckets: [{ key: 'Textiles', doc_count: 2 }], sum_other_doc_count: 0 },
        },
      }),
    );
    const result = await search({
      acquisition_year: 'recorded',
      acquired_from: 1933,
      limit: 0,
      facets: ['department'],
    });
    expect(filtersOf(fetchFake)).toContainEqual({ exists: { field: 'fiscal_year' } });
    expect(structuredOf<SearchRun>(result)).toMatchObject({
      totalCount: 2,
      shown: 0,
      facets: { department: [{ value: 'Textiles', count: 2 }] },
      notice: expect.stringContaining(ACQUIRED_EXCLUSION),
    });
    expect(contentText(result)).toContain('Textiles (2)');
    expect(contentText(result)).toContain(ACQUIRED_EXCLUSION);
    expect(structuredOf<SearchRun>(result).notice).not.toMatch(/drop acquired_from/i);
  });

  it('describes artist stop words and the unrecorded-year route on the acquired bounds', () => {
    const shape = searchArtworks.input.shape;
    expect(shape.artist.description).toContain(
      'All words must match except standalone punctuation, a leading The, A or An, and later stop words such as of and the. Other first words (Will Wilson), an inner "and" and the initial A or A. (William A. Davis) stay in the match. Within one credit, "and" also matches & between whole words. Bare "a" matches à only for a whole credit.',
    );
    for (const bound of [shape.acquired_from, shape.acquired_to]) {
      expect(bound.description).toContain(
        'list them with acquisition_year "unrecorded" and no acquired_from or acquired_to',
      );
    }
  });

  it('keeps the exclusion at the page cap and past the last match', async () => {
    const fetchFake = installAicService(scriptedFetch(numberedSearch(100, artworkRecord)));
    const input = { acquisition_year: 'unrecorded', limit: 100 };
    const full = await search(input);
    expect(structuredOf<SearchRun>(full).artworks).toHaveLength(100);
    expect(contentText(full)).toContain('(id 100)');
    const past = await search({ ...input, page: 2 });
    expect(structuredOf<SearchRun>(past).notice).toContain('past the last match');
    expect(contentText(past)).toContain('past the last match');
    for (const call of [0, 1]) {
      expect(bodyOf(fetchFake, call).query).toEqual({
        bool: { must_not: [{ exists: { field: 'fiscal_year' } }] },
      });
    }
  });
});

// --- Provenance -----------------------------------------------------------------------

describe('publishing level and field-scoped history searches', () => {
  it('keeps levels as published, including new labels, and omits a missing one', async () => {
    const fetch = serve(
      searchEnvelope([
        { id: 1, publishing_verification_level: 'Web Basic' },
        { id: 2, publishing_verification_level: 'Study [copy]' },
        { id: 3, publishing_verification_level: null },
      ]),
    );
    const result = await search({ publishing_level: 'Web Basic' });
    expect(filtersOf(fetch)).toEqual([{ terms: { publishing_verification_level: ['Web Basic'] } }]);
    const out = structuredOf<SearchRun>(result);
    expect(out.artworks.map((row) => row.publishing_level)).toEqual([
      'Web Basic',
      'Study [copy]',
      undefined,
    ]);
    expect(out.artworks[2]).not.toHaveProperty('publishing_level');
    const text = markdownText(textOf(result));
    expect(text).toContain('Publishing level: Web Basic');
    expect(text).toContain('Publishing level: Study [copy]');
    expect(text.match(/Publishing level:/g)).toHaveLength(2);
  });

  it.each([
    ['Web Cataloged, Web Everything'],
    [['Web Cataloged', 'Web Everything', 'Web Cataloged']],
  ])(
    'counts a union of levels without losing facets or the unrecorded filter (%j)',
    async (publishing_level) => {
      const fetch = serve(
        searchEnvelope([], 3, {
          aggregations: {
            style: { buckets: [{ key: 'Test', doc_count: 2 }], sum_other_doc_count: 0 },
          },
        }),
      );
      const result = await search({
        publishing_level,
        provenance: 'unrecorded',
        facets: ['style'],
        limit: 0,
      });
      expect(bodyOf(fetch)).toMatchObject({
        limit: 0,
        query: {
          bool: {
            filter: [
              { terms: { publishing_verification_level: ['Web Cataloged', 'Web Everything'] } },
            ],
            must_not: [{ exists: { field: 'provenance_text' } }],
          },
        },
      });
      expect(structuredOf<SearchRun>(result)).toMatchObject({
        totalCount: 3,
        facets: { style: [{ value: 'Test', count: 2 }] },
      });
      expect(contentText(result)).toContain('Test');
      expect(contentText(result)).toContain('3 total');
    },
  );

  it('keeps scoped clauses on a long combined request and gives accurate empty-result guidance', async () => {
    const fetch = installAicService(scriptedFetch(behindFirewall(emptyResponder)));
    const result = await search({
      query: '水'.repeat(200),
      style: 'Post–Impressionism',
      artist: 'Adler and Sullivan',
      provenance: 'recorded',
      provenance_text: '"Potter Palmer" -Paris',
      exhibition_text: '"Amon Carter" | Chicago',
      publishing_level: 'Web Everything',
      sort: 'date_asc',
      limit: 0,
    });
    const { method, body } = searchCallOf(fetch);
    expect(method).toBe('POST');
    expect(body.query).toMatchObject({
      bool: {
        filter: expect.arrayContaining([
          { exists: { field: 'provenance_text' } },
          {
            simple_query_string: {
              query: '"Potter Palmer" -Paris',
              fields: ['provenance_text'],
              default_operator: 'and',
            },
          },
          { exists: { field: 'exhibition_history' } },
          {
            simple_query_string: {
              query: '"Amon Carter" | Chicago',
              fields: ['exhibition_history'],
              default_operator: 'and',
            },
          },
          { terms: { publishing_verification_level: ['Web Everything'] } },
        ]),
      },
    });
    const out = structuredOf<SearchRun>(result);
    expect(out.sort_applied).toBe('date_asc');
    for (const field of ['provenance_text', 'exhibition_text', 'publishing_level']) {
      expect(out.notice).toContain(field);
      expect(contentText(result)).toContain(field);
    }
    expect(out.notice).not.toContain('Drop provenance "recorded"');
  });

  it.each([
    [{ provenance: 'recorded', provenance_text: 'Palmer' }, 'provenance_text'],
    [{ publishing_level: 'Web Basic', provenance_text: '-Palmer' }, 'provenance_text'],
    [{ exhibition_text: '-Chicago' }, 'exhibition_text'],
  ] as const)('keeps zero-hit advice specific to the text filter for %j', async (input, field) => {
    emptyResults();
    const result = await search({ ...input, limit: 0 });
    for (const surface of [structuredOf<SearchRun>(result).notice, contentText(result)]) {
      expect(surface).toContain(`Try a different search in ${field} or omit that filter.`);
    }
  });

  it('keeps omission distinct from malformed levels and missing search terms', async () => {
    const fetch = emptyResults();
    await search({ provenance_text: ' ', exhibition_text: '', publishing_level: '  ' });
    expect(bodyOf(fetch)).not.toHaveProperty('query');
    for (const publishing_level of [[], ['Web Basic', 'Wrong'], 'Web']) {
      expect(errorOf(await search({ publishing_level })).data.reason).toBe('invalid_arguments');
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ provenance_text: '---' }, 'history_without_terms'],
    [{ exhibition_text: '*', query: 'Monet' }, 'history_without_terms'],
    [{ provenance_text: 'Palmer', provenance: 'unrecorded' }, 'conflicting_provenance'],
  ] as const)('rejects %j before fetching and explains recovery', async (input, reason) => {
    const fetch = emptyResults();
    const result = await search(input);
    const error = errorOf(result);
    expect(error.data).toMatchObject({ reason, retryable: false });
    expect(error.data.recovery?.hint).toContain('provenance_text');
    expect(textOf(result)).toContain('Recovery:');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('artic_search_artworks provenance', () => {
  it('filters on provenance_text and returns the rows on both surfaces', async () => {
    const fetchFake = installAicService(scriptedFetch(jsonResponder(searchEnvelope(rows(2), 2))));
    const result = await search({ provenance: 'recorded', department: 'Textiles' });
    expect(filtersOf(fetchFake)).toEqual([
      { term: { 'department_title.keyword': { value: 'Textiles', case_insensitive: true } } },
      { exists: { field: 'provenance_text' } },
    ]);
    expect(structuredOf<SearchRun>(result).artworks.map((artwork) => artwork.id)).toEqual([1, 2]);
    expect(contentText(result)).toContain('(id 2)');
    await search({ provenance: 'unrecorded' });
    expect(bodyOf(fetchFake, 1).query).toEqual({
      bool: { must_not: [{ exists: { field: 'provenance_text' } }] },
    });
  });

  it.each(['', '   '])('reads a blank %j as unset', async (provenance) => {
    const fetchFake = emptyResults();
    expect((await search({ provenance })).isError).toBeUndefined();
    expect(bodyOf(fetchFake)).toEqual({
      page: 1,
      limit: 10,
      fields: FIELDS,
      preference: SEARCH_PREFERENCE,
    });
  });

  it('says the filter reads presence, not completeness, and what acquired years still leave out', () => {
    const schema = z.toJSONSchema(searchArtworks.input, { io: 'input' });
    expect(schema.properties?.provenance).toStrictEqual({
      type: 'string',
      enum: ['recorded', 'unrecorded'],
      description:
        'recorded keeps only works whose record carries provenance text and unrecorded only those without it. Presence does not establish completeness. Web Basic records lack provenance, exhibition history, publication history and inscriptions. With acquired_from or acquired_to, works with no recorded acquisition year are still left out.',
    });
    expect(schema.required ?? []).not.toContain('provenance');
  });
});

// --- Validation -----------------------------------------------------------------------

describe('artic_search_artworks validation', () => {
  it.each([
    ['a noncanonical limit', { limit: '01001' }, 'limit'],
    ['a negative limit', { limit: -1 }, 'limit'],
    ['page 0', { page: 0 }, 'page'],
    ['page 1001', { page: 1001 }, 'page'],
    ['an unknown sort', { sort: 'newest' }, 'sort'],
    ['an unknown provenance', { provenance: 'complete' }, 'provenance'],
    ['an unknown acquisition_year', { acquisition_year: 'missing' }, 'acquisition_year'],
    ['a numeric acquisition_year', { acquisition_year: 1945 }, 'acquisition_year'],
    ['a boolean provenance', { provenance: true }, 'provenance'],
    ['an unknown facet', { facets: 'department,bogus' }, 'facets'],
    ['artist_id 0', { artist_id: 0 }, 'artist_id'],
    ['a fractional artist_id', { artist_id: 1.5 }, 'artist_id'],
    ['year_from past 2100', { year_from: 2101 }, 'year_from'],
    ['year_to before -8000', { year_to: -8001 }, 'year_to'],
    ['acquired_from before 1879', { acquired_from: 1878 }, 'acquired_from'],
    ['acquired_to past 2100', { acquired_to: 2101 }, 'acquired_to'],
    ['a fractional acquired_from', { acquired_from: 1933.5 }, 'acquired_from'],
    ['a zero-padded acquired_to string', { acquired_to: '01945' }, 'acquired_to'],
    ['height_from 0', { height_from: 0 }, 'height_from'],
    ['a negative height_to', { height_to: -5 }, 'height_to'],
    ['a fractional height_from', { height_from: 20.5 }, 'height_from'],
    ['a spelled zero width_from', { width_from: '0' }, 'width_from'],
    ['a negative spelled width_to', { width_to: '-10' }, 'width_to'],
    ['a fractional spelled width_from', { width_from: '12.5' }, 'width_from'],
    ['a zero-padded height_from string', { height_from: '0100' }, 'height_from'],
    ['a scientific-notation width_to string', { width_to: '1e2' }, 'width_to'],
    ['a non-numeric height_to string', { height_to: 'tall' }, 'height_to'],
    ['an upper-case has_image string', { has_image: 'TRUE' }, 'has_image'],
    ['a has_sound string that is not true or false', { has_sound: 'yes' }, 'has_sound'],
    ['a 201-character query', { query: 'x'.repeat(201) }, 'query'],
    ['a 121-character artist', { artist: 'x'.repeat(121) }, 'artist'],
    ['a 121-character department', { department: 'x'.repeat(121) }, 'department'],
    ['a 121-character material', { material: 'x'.repeat(121) }, 'material'],
    ['a 121-character technique', { technique: 'x'.repeat(121) }, 'technique'],
    ['a 121-character theme', { theme: 'x'.repeat(121) }, 'theme'],
  ])('rejects %s without calling upstream', async (_name, input, field) => {
    const fetchFake = emptyResults();
    const error = errorOf(await search(input));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data.reason).toBe('invalid_arguments');
    // At the field's own path: an unknown key is reported at the root, so it never passes here.
    expect((error.data.issues as { path: unknown[] }[]).map((issue) => issue.path[0])).toContain(
      field,
    );
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('cuts an over-long facet list before validation so it fails with a bounded issue count', async () => {
    emptyResults();
    const facets = [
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
      'artist',
      ...Array.from({ length: 40 }, (_, index) => `bogus${index}`),
    ];
    const error = errorOf(await search({ facets }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect((error.data.issues as unknown[]).length).toBeLessThanOrEqual(2);
  });

  it('accepts the boundary values 0, 100, 1, and 1000', async () => {
    const fetchFake = installAicService(
      scriptedFetch(
        jsonResponder(searchEnvelope([], 0)),
        jsonResponder(searchEnvelope([], 0)),
        jsonResponder(searchEnvelope([], 0)),
      ),
    );
    expect((await search({ limit: 0 })).isError).toBeUndefined();
    const atCap = await search({ limit: 100 });
    expect(atCap.isError).toBeUndefined();
    expect(structuredOf<SearchRun>(atCap).cap).toBe(100);
    expect(bodyOf(fetchFake, 1)).toMatchObject({ limit: 100 });
    expect((await search({ page: 1000, limit: 1 })).isError).toBeUndefined();
  });

  it('describes what each sort leaves out and what the acquisition fields mean', () => {
    const acquiredBounds = { type: 'integer', minimum: 1879, maximum: 2100 };
    expect(z.toJSONSchema(searchArtworks.input, { io: 'input' })).toMatchObject({
      properties: {
        sort: {
          enum: ['relevance', 'date_asc', 'date_desc', 'acquired_desc', 'acquired_asc'],
          description: expect.stringMatching(
            /works without one come last, and records with a placeholder start year \(outside -8000 to 2100\) are left out\..*no recorded fiscal year last/,
          ),
        },
        acquired_from: {
          ...acquiredBounds,
          description: expect.stringMatching(/never match.*complete provenance-review set/),
        },
        acquired_to: { ...acquiredBounds, description: expect.stringContaining('never match') },
      },
    });
    expect(z.toJSONSchema(searchArtworks.output)).toMatchObject({
      properties: {
        artworks: {
          items: {
            required: expect.arrayContaining(['main_reference_number']),
            properties: {
              acquisition_fiscal_year: {
                description: expect.stringMatching(
                  /fiscal year in which the museum acquired the work.*main_reference_number cannot establish it. Absent when unrecorded/,
                ),
              },
            },
          },
        },
      },
    });
    expect(z.toJSONSchema(searchArtworks.output)).not.toMatchObject({
      properties: {
        artworks: { items: { required: expect.arrayContaining(['acquisition_fiscal_year']) } },
      },
    });
  });
});

describe('artic_search_artworks query text', () => {
  const MATCH_ALL = 'query * matched every artwork; only the other filters applied.';
  const PAINTING = {
    term: { 'artwork_type_title.keyword': { value: 'Painting', case_insensitive: true } },
  };

  it('reads a blank query as unset', async () => {
    const fetchFake = emptyResults();
    const out = structuredOf<SearchRun>(await search({ query: '   ' }));
    expect(bodyOf(fetchFake)).toEqual({
      page: 1,
      limit: 10,
      fields: FIELDS,
      preference: SEARCH_PREFERENCE,
    });
    expect(out).toMatchObject({ sort_applied: 'popularity', notice: 'No artworks matched.' });
  });

  it('sends query * as no text condition, in popularity order like an omitted query', async () => {
    const withoutQuery = serve(searchEnvelope(rows(10), 4008));
    await search({ artwork_type: 'Painting' });
    const fetchFake = serve(searchEnvelope(rows(10), 4008));
    const out = structuredOf<SearchRun>(await search({ query: '*', artwork_type: 'Painting' }));
    expect(bodyOf(fetchFake)).toEqual(bodyOf(withoutQuery));
    expect(bodyOf(fetchFake)).not.toHaveProperty('q');
    expect(bodyOf(fetchFake)).toMatchObject({ query: { bool: { filter: [PAINTING] } } });
    expect(out).toMatchObject({
      totalCount: 4008,
      shown: 10,
      next_page: 2,
      sort_applied: 'popularity',
    });
  });

  it('says on both surfaces that query * matched every artwork', async () => {
    serve(searchEnvelope(rows(10), 4008));
    const result = await search({ query: '*', artwork_type: 'Painting' });
    expect(structuredOf<SearchRun>(result).notice).toBe(
      `${MATCH_ALL} More matches: call again with page 2.`,
    );
    expect(markdownText(contentText(result))).toContain(MATCH_ALL);
  });

  it('gives no query advice when query * matches nothing under the filters', async () => {
    emptyResults();
    const result = await search({ query: '*', artwork_type: 'Nope' });
    expect(structuredOf<SearchRun>(result).notice).toBe(
      `${MATCH_ALL} No artworks matched. Check filter values with artic_lookup_vocabulary (vocabulary "artwork_type"). Use whole values. Case, apostrophe and dash variants, and repeated spaces are ignored.`,
    );
  });

  it('keeps a query with a term beside * as a text search, without the notice', async () => {
    const fetchFake = emptyResults();
    const out = structuredOf<SearchRun>(await search({ query: 'monet | *' }));
    expect(bodyOf(fetchFake)).toMatchObject({
      q: 'monet | *',
      query: { bool: { must: [{ simple_query_string: { query: 'monet |' } }] } },
    });
    expect(out).toMatchObject({ sort_applied: 'relevance', totalCount: 0 });
    expect(out.notice).toContain('No artworks matched.');
    expect(out.notice).not.toContain(MATCH_ALL);
  });

  it('refuses a query with no term before any upstream call, on both surfaces', async () => {
    const fetchFake = emptyResults();
    const result = await search({ query: '-*', artwork_type: 'Painting' });
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('query_without_terms');
    expect(error.message).toBe(
      'query holds no word or number to search for; try words such as "water lilies".',
    );
    expect(error.data.recovery?.hint).toBe(
      'Put a word or number in query, or omit query to list artworks by the other filters alone.',
    );
    expect(markdownText(textOf(result))).toContain(
      'query holds no word or number to search for; try words such as "water lilies".\nRecovery: Put a word or number in query, or omit query',
    );
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('declares query_without_terms as a caller-input notice', () => {
    expect(
      searchArtworks.errors?.find((entry) => entry.reason === 'query_without_terms'),
    ).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      retryable: false,
      severity: 'notice',
    });
  });
});

describe('artic_search_artworks window and range guards', () => {
  it.each([
    [85, 12],
    [11, 100],
    [50, 100],
    [1000, 2],
    [501, 2],
    [101, 10],
  ])(
    'fails page %i with limit %i as page_beyond_window before calling upstream',
    async (page, limit) => {
      const fetchFake = emptyResults();
      const result = await search({ page, limit });
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('page_beyond_window');
      expect(error.data.recovery?.hint).toBe(PAGE_BOUND_RECOVERY);
      expect(error.message).toContain(`Page ${page} with limit ${limit}`);
      expect(textOf(result)).toContain(`Recovery: ${PAGE_BOUND_RECOVERY}`);
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it.each([
    [125, 8],
    [1000, 1],
    [500, 2],
    [100, 10],
    [10, 100],
  ])('allows page %i with limit %i, exactly on the window edge', async (page, limit) => {
    const fetchFake = emptyResults();
    expect((await search({ page, limit })).isError).toBeUndefined();
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });

  it('fails year_from above year_to as invalid_year_range before calling upstream', async () => {
    const fetchFake = emptyResults();
    const result = await search({ year_from: 2000, year_to: 1900 });
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('invalid_year_range');
    expect(error.data.recovery?.hint).toBe(YEAR_RANGE_RECOVERY);
    expect(error.message).toContain('year_from 2000 is later than year_to 1900');
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('fails acquired_from above acquired_to as invalid_year_range before calling upstream', async () => {
    const fetchFake = emptyResults();
    const result = await search({ acquired_from: 2000, acquired_to: 1990 });
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('invalid_year_range');
    expect(error.data.recovery?.hint).toBe(YEAR_RANGE_RECOVERY);
    expect(error.message).toContain('acquired_from 2000 is later than acquired_to 1990');
    expect(textOf(result)).toContain(`Recovery: ${YEAR_RANGE_RECOVERY}`);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('accepts acquired years at 1879 and 2100 and an equal acquired_from and acquired_to', async () => {
    const fetchFake = installAicService(
      scriptedFetch(jsonResponder(searchEnvelope([], 0)), jsonResponder(searchEnvelope([], 0))),
    );
    expect((await search({ acquired_from: 1879, acquired_to: 2100 })).isError).toBeUndefined();
    expect((await search({ acquired_from: 1942, acquired_to: 1942 })).isError).toBeUndefined();
    expect(filtersOf(fetchFake, 0)).toEqual([{ range: { fiscal_year: { gte: 1879, lte: 2100 } } }]);
    expect(filtersOf(fetchFake, 1)).toEqual([{ range: { fiscal_year: { gte: 1942, lte: 1942 } } }]);
  });

  it.each([
    [
      'height_from above height_to',
      { height_from: 200, height_to: 100 },
      'height_from 200 is greater than height_to 100',
    ],
    [
      'width_from above width_to',
      { width_from: 500, width_to: 400 },
      'width_from 500 is greater than width_to 400',
    ],
    [
      'spelled reversed height bounds',
      { height_from: '300', height_to: ' 20 ' },
      'height_from 300 is greater than height_to 20',
    ],
  ])(
    'fails %s as invalid_dimension_range before calling upstream',
    async (_name, input, message) => {
      const fetchFake = emptyResults();
      const result = await search(input);
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('invalid_dimension_range');
      expect(error.data.recovery?.hint).toBe(DIMENSION_RANGE_RECOVERY);
      expect(error.message).toContain(message);
      expect(textOf(result)).toContain(`Recovery: ${DIMENSION_RANGE_RECOVERY}`);
      expect(fetchFake).not.toHaveBeenCalled();
    },
  );

  it('declares invalid_dimension_range as a non-retryable caller-input notice', () => {
    expect(
      searchArtworks.errors?.find((entry) => entry.reason === 'invalid_dimension_range'),
    ).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      retryable: false,
      severity: 'notice',
      recovery: DIMENSION_RANGE_RECOVERY,
    });
  });

  it('reports the window before the dimension range when both are violated', async () => {
    emptyResults();
    const error = errorOf(await search({ page: 101, limit: 10, height_from: 300, height_to: 20 }));
    expect(error.data.reason).toBe('page_beyond_window');
  });

  it('accepts equal, spelled, and large archive-scale dimension bounds', async () => {
    const fetchFake = installAicService(
      scriptedFetch(
        jsonResponder(searchEnvelope([], 0)),
        jsonResponder(searchEnvelope([], 0)),
        jsonResponder(searchEnvelope([], 0)),
      ),
    );
    expect((await search({ height_from: 100, height_to: 100 })).isError).toBeUndefined();
    expect(
      (await search({ height_from: ' 1 ', width_from: '248412', width_to: '248412' })).isError,
    ).toBeUndefined();
    expect((await search({ width_to: Number.MAX_SAFE_INTEGER })).isError).toBeUndefined();
    expect(filtersOf(fetchFake, 0)).toEqual([
      {
        bool: {
          should: [
            { range: { 'dimensions_detail.height': { gte: 100, lte: 100 } } },
            {
              bool: {
                must: [{ range: { 'dimensions_detail.diameter': { gte: 100, lte: 100 } } }],
                must_not: [{ exists: { field: 'dimensions_detail.height' } }],
              },
            },
          ],
          minimum_should_match: 1,
        },
      },
    ]);
    expect(filtersOf(fetchFake, 1)).toEqual([
      {
        bool: {
          should: [
            { range: { 'dimensions_detail.height': { gte: 1 } } },
            {
              bool: {
                must: [{ range: { 'dimensions_detail.diameter': { gte: 1 } } }],
                must_not: [{ exists: { field: 'dimensions_detail.height' } }],
              },
            },
          ],
          minimum_should_match: 1,
        },
      },
      {
        bool: {
          should: [
            { range: { 'dimensions_detail.width': { gte: 248412, lte: 248412 } } },
            {
              bool: {
                must: [{ range: { 'dimensions_detail.diameter': { gte: 248412, lte: 248412 } } }],
                must_not: [{ exists: { field: 'dimensions_detail.width' } }],
              },
            },
          ],
          minimum_should_match: 1,
        },
      },
    ]);
    expect(filtersOf(fetchFake, 2)).toEqual([
      {
        bool: {
          should: [
            { range: { 'dimensions_detail.width': { lte: Number.MAX_SAFE_INTEGER } } },
            {
              bool: {
                must: [
                  { range: { 'dimensions_detail.diameter': { lte: Number.MAX_SAFE_INTEGER } } },
                ],
                must_not: [{ exists: { field: 'dimensions_detail.width' } }],
              },
            },
          ],
          minimum_should_match: 1,
        },
      },
    ]);
  });

  it('reports the window before the year range when both are violated', async () => {
    emptyResults();
    const error = errorOf(await search({ page: 101, limit: 10, year_from: 2000, year_to: 1900 }));
    expect(error.data.reason).toBe('page_beyond_window');
  });

  it.each([
    ['Invalid limit', API_INVALID_LIMIT_BODY],
    ['Invalid number of results', API_INVALID_RESULTS_BODY],
  ])(
    'maps an upstream 403 "%s" to page_beyond_window with the declared recovery',
    async (_name, body) => {
      installAicService(scriptedFetch(jsonResponder(body, 403)));
      const result = await search({ query: 'water' });
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('page_beyond_window');
      expect(error.data.recovery?.hint).toBe(PAGE_BOUND_RECOVERY);
    },
  );
});

// --- Pagination and enrichment -----------------------------------------------------------

describe('artic_search_artworks paging', () => {
  it('returns the zero-result page with every required enrichment field', async () => {
    emptyResults();
    const out = structuredOf<SearchRun>(await search({ query: 'nonexistent' }));
    expect(out).toEqual({
      artworks: [],
      page: 1,
      has_more: false,
      sort_applied: 'relevance',
      license_text: ARTWORK_LICENSE,
      totalCount: 0,
      truncated: false,
      shown: 0,
      cap: 10,
      notice: 'No artworks matched. Check the spelling of the query text, or try a broader term.',
    });
  });

  it('fails a page whose envelope reports no total rather than counting its rows', async () => {
    serve({ data: [artworkRecord(1)], info: { license_text: 'x' } });
    const result = await search();
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(textOf(result)).toContain('not the expected JSON envelope');
  });

  it('returns the under-cap page with the total, no next page, and no notice', async () => {
    serve(searchEnvelope(rows(3), 3));
    const out = structuredOf<SearchRun>(await search());
    expect(out).toMatchObject({
      page: 1,
      has_more: false,
      totalCount: 3,
      truncated: false,
      shown: 3,
      cap: 10,
    });
    expect(out.artworks.map((artwork) => artwork.id)).toEqual([1, 2, 3]);
    expect(out).not.toHaveProperty('next_page');
    expect(out).not.toHaveProperty('notice');
  });

  it('points at the next page when matches remain inside the window', async () => {
    serve(searchEnvelope(rows(10), 25));
    const out = structuredOf<SearchRun>(await search());
    expect(out).toMatchObject({
      has_more: true,
      next_page: 2,
      totalCount: 25,
      truncated: true,
      shown: 10,
      cap: 10,
      notice: 'More matches: call again with page 2.',
    });
  });

  it('ends on the last partial page', async () => {
    serve(searchEnvelope(rows(5, 21), 25));
    const out = structuredOf<SearchRun>(await search({ page: 3 }));
    expect(out).toMatchObject({ page: 3, has_more: false, truncated: false, shown: 5 });
    expect(out).not.toHaveProperty('next_page');
    expect(out).not.toHaveProperty('notice');
  });

  it('has no more when the page ends exactly on the total', async () => {
    serve(searchEnvelope(rows(10, 11), 20));
    const out = structuredOf<SearchRun>(await search({ page: 2 }));
    expect(out.has_more).toBe(false);
    expect(out).not.toHaveProperty('next_page');
  });

  it('explains a page past the last match', async () => {
    serve(searchEnvelope([], 25));
    const out = structuredOf<SearchRun>(await search({ page: 4 }));
    expect(out).toMatchObject({ has_more: false, truncated: false, shown: 0, totalCount: 25 });
    expect(out.notice).toBe('Page 4 is past the last match (25 total); request a lower page.');
  });

  it('offers page 100 at limit 10 because it still ends inside the window', async () => {
    serve(searchEnvelope(rows(10, 981), 5000));
    const out = structuredOf<SearchRun>(await search({ page: 99, limit: 10 }));
    expect(out).toMatchObject({ has_more: true, next_page: 100 });
  });

  it('points the last whole page at the page that crosses 1,000', async () => {
    serve(searchEnvelope(rows(12, 985), 5000));
    const out = structuredOf<SearchRun>(await search({ page: 83, limit: 12 }));
    expect(out).toMatchObject({
      has_more: true,
      next_page: 84,
      truncated: true,
      shown: 12,
      notice: 'More matches: call again with page 84.',
    });
  });

  it('returns the matches left inside the window on the crossing page and says it was shortened', async () => {
    const fetchFake = installAicService(scriptedFetch(numberedSearch(5000, artworkRecord)));
    const result = await search({ page: 84, limit: 12, acquired_from: 1933 });
    const out = structuredOf<SearchRun>(result);
    expect(out).toMatchObject({
      page: 84,
      has_more: true,
      truncated: true,
      totalCount: 5000,
      shown: 4,
      cap: 12,
      notice: `${SHORTENED_84_OF_12} ${WINDOW_NOTICE} ${ACQUIRED_EXCLUSION}`,
    });
    expect(out.artworks.map((artwork) => artwork.id)).toEqual([997, 998, 999, 1000]);
    expect(out).not.toHaveProperty('next_page');
    expect(bodyOf(fetchFake)).toMatchObject({ from: 996, limit: 4 });
    // The trailer reads shown 4, cap 12, then why.
    expect(contentText(result)).toContain(
      `**truncated:** true\n**shown:** 4\n**cap:** 12\n> ${SHORTENED_84_OF_12} ${WINDOW_NOTICE} ${ACQUIRED_EXCLUSION}`,
    );
    for (const id of [997, 998, 999, 1000]) expect(contentText(result)).toContain(`(id ${id})`);
  });

  it.each([
    [1000, [997, 998, 999, 1000]],
    [998, [997, 998]],
  ])('ends all %i matches on the crossing page', async (total, ids) => {
    installAicService(scriptedFetch(numberedSearch(total, artworkRecord)));
    const result = await search({ page: 84, limit: 12 });
    const out = structuredOf<SearchRun>(result);
    expect(out).toMatchObject({
      has_more: false,
      truncated: false,
      totalCount: total,
      shown: ids.length,
      cap: 12,
    });
    expect(out.artworks.map((artwork) => artwork.id)).toEqual(ids);
    expect(out).not.toHaveProperty('next_page');
    expect(out).not.toHaveProperty('notice');
    expect(contentText(result)).toContain(
      `**truncated:** false\n**shown:** ${ids.length}\n**cap:** 12`,
    );
    expect(contentText(result)).not.toContain('shorter than the limit');
  });

  it('explains a crossing page past the last match rather than calling it shortened', async () => {
    installAicService(scriptedFetch(numberedSearch(995, artworkRecord)));
    const result = await search({ page: 84, limit: 12 });
    const out = structuredOf<SearchRun>(result);
    const pastEnd = 'Page 84 is past the last match (995 total); request a lower page.';
    expect(out).toMatchObject({ has_more: false, truncated: false, shown: 0, notice: pastEnd });
    expect(out).not.toHaveProperty('next_page');
    expect(contentText(result)).toContain(`> ${pastEnd}`);
  });

  it('gives zero-hit guidance on the crossing page of a search that matches nothing', async () => {
    emptyResults();
    const out = structuredOf<SearchRun>(await search({ page: 84, limit: 12, department: 'Nope' }));
    expect(out.notice).toMatch(/^No artworks matched\. Check filter values/);
    expect(out.notice).not.toContain('shorter than');
  });

  it('at limit 100 points page 9 to page 10, which ends the window at match 1,000', async () => {
    const fetchFake = installAicService(
      scriptedFetch(
        jsonResponder(searchEnvelope(rows(100, 801), 5000)),
        jsonResponder(searchEnvelope(rows(100, 901), 5000)),
      ),
    );
    const ninth = structuredOf<SearchRun>(await search({ page: 9, limit: 100 }));
    expect(ninth).toMatchObject({ page: 9, has_more: true, next_page: 10, shown: 100, cap: 100 });
    const tenth = await search({ page: 10, limit: 100 });
    const out = structuredOf<SearchRun>(tenth);
    expect(out).toMatchObject({ page: 10, has_more: true, truncated: true, shown: 100, cap: 100 });
    expect(out.artworks.map((artwork) => artwork.id)).toEqual(
      Array.from({ length: 100 }, (_, index) => 901 + index),
    );
    expect(out).not.toHaveProperty('next_page');
    expect(out.notice).toBe(WINDOW_NOTICE);
    expect(contentText(tenth)).toContain(WINDOW_NOTICE);
    expect(contentText(tenth)).toContain('(id 1000)');
    expect(bodyOf(fetchFake, 1)).toMatchObject({ page: 10, limit: 100 });
  });

  it('returns counts only for limit 0, reporting that rows exist', async () => {
    serve(
      searchEnvelope([], 7, {
        aggregations: {
          department: { buckets: [{ key: 'Textiles', doc_count: 7 }], sum_other_doc_count: 0 },
        },
      }),
    );
    const out = structuredOf<SearchRun>(await search({ limit: 0, facets: ['department'] }));
    expect(out).toMatchObject({
      artworks: [],
      has_more: true,
      totalCount: 7,
      truncated: true,
      shown: 0,
      cap: 0,
      notice: 'Counts only (limit 0); set limit between 1 and 100 to list the matching artworks.',
    });
    expect(out).not.toHaveProperty('next_page');
  });

  it('treats a limit 0 search with no matches as zero-hit', async () => {
    serve(searchEnvelope([], 0));
    const out = structuredOf<SearchRun>(await search({ limit: 0 }));
    expect(out).toMatchObject({ has_more: false, truncated: false, cap: 0 });
    expect(out.notice).toBe('No artworks matched.');
  });

  it('serves a limit 0 count-only page on page 1000', async () => {
    const fetchFake = serve(searchEnvelope([], 3));
    const out = structuredOf<SearchRun>(await search({ limit: 0, page: 1000 }));
    expect(out.totalCount).toBe(3);
    expect(bodyOf(fetchFake)).toMatchObject({ page: 1000, limit: 0 });
  });

  it('fails a page with a row that has no integer id rather than skipping the row', async () => {
    serve(searchEnvelope([artworkRecord(1), { title: 'no id' }], 2));
    const result = await search();
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(textOf(result)).toContain('not the expected JSON envelope');
  });
});

describe('artic_search_artworks zero-hit guidance', () => {
  const zeroHit = async (input: Record<string, unknown>) => {
    emptyResults();
    return structuredOf<SearchRun>(await search(input)).notice;
  };

  it('is the bare sentence when nothing narrows the search', async () => {
    expect(await zeroHit({})).toBe('No artworks matched.');
  });

  it('sends vocabulary filters to artic_lookup_vocabulary by name', async () => {
    expect(await zeroHit({ department: 'Nope' })).toBe(
      'No artworks matched. Check filter values with artic_lookup_vocabulary (vocabulary "department"). Use whole values. Case, apostrophe and dash variants, and repeated spaces are ignored.',
    );
    expect(await zeroHit({ gallery: '240', department: 'Nope' })).toContain(
      '(vocabulary "department", "gallery")',
    );
  });

  it('names the material, technique, and theme vocabularies in field table order', async () => {
    expect(await zeroHit({ theme: 'z', material: 'unobtainium', technique: 'y' })).toBe(
      'No artworks matched. Check filter values with artic_lookup_vocabulary (vocabulary "material", "technique", "theme"). Use whole values. Case, apostrophe and dash variants, and repeated spaces are ignored.',
    );
    expect(await zeroHit({ gallery: '240', theme: 'z', department: 'Nope' })).toContain(
      '(vocabulary "department", "theme", "gallery")',
    );
  });

  it('carries the zero-hit guidance for a new filter on both surfaces', async () => {
    emptyResults();
    const result = await search({ material: 'unobtainium', limit: 0 });
    const out = structuredOf<SearchRun>(result);
    expect(out).toMatchObject({ totalCount: 0, shown: 0, has_more: false });
    expect(out.notice).toContain('(vocabulary "material")');
    expect(textOf(result)).toContain('No artwork rows on this page.');
    expect(contentText(result)).toContain('(vocabulary "material")');
  });

  it('sends an artist name to artic_search_artists', async () => {
    expect(await zeroHit({ artist: 'Nobody' })).toContain(
      'Resolve the name with artic_search_artists and pass artist_id instead.',
    );
  });

  it.each(['Charles and Ray Eames', 'Charles\tAND\nRay Eames'])(
    'suggests one partner for %j on both surfaces without dropping the conjunction',
    async (artist) => {
      const fetchFake = emptyResults();
      const result = await search({ artist, artist_id: 36231, limit: 0 });
      const out = structuredOf<SearchRun>(result);
      expect(out.notice).toContain('one partner');
      expect(out.notice).toContain('Ray Eames');
      expect(out.notice).toContain('Confirm the id');
      expect(contentText(result)).toContain('Ray Eames');
      expect(filtersOf(fetchFake)).toHaveProperty(
        '0.bool.should.0.match.artist_titles.query',
        artist,
      );
      expect(fetchFake).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['Anderson', 'Pond and', 'and Pond', '"Pond and Pond"', 'Caron a Lille', 'Pond and &'])(
    'omits the partner hint without an inner conjunction in %j',
    async (artist) => {
      expect(await zeroHit({ artist })).not.toContain('one partner');
    },
  );

  it('asks to confirm an artist id', async () => {
    expect(await zeroHit({ artist_id: 5 })).toContain(
      'Confirm the id with artic_search_artists (ids mode); an agent with no artworks matches nothing.',
    );
  });

  it('warns about all-words matching only from three words on', async () => {
    expect(await zeroHit({ query: 'water lilies' })).not.toContain('All words must match');
    expect(await zeroHit({ query: 'water   lilies  monet' })).toContain(
      'All words must match; try fewer words or quote an exact phrase.',
    );
  });

  it('names the scope flags that are set, in a fixed order', async () => {
    expect(await zeroHit({ has_image: true, public_domain_only: true })).toContain(
      'Drop public_domain_only / has_image to widen the set.',
    );
    expect(
      await zeroHit({ has_image: true, on_view_only: true, public_domain_only: true }),
    ).toContain('Drop public_domain_only / on_view_only / has_image to widen the set.');
    expect(await zeroHit({ has_sound: true })).toBe(
      'No artworks matched. Drop has_sound to widen the set.',
    );
    expect(
      await zeroHit({
        has_sound: true,
        has_image: true,
        on_view_only: true,
        public_domain_only: true,
      }),
    ).toContain('Drop public_domain_only / on_view_only / has_image / has_sound to widen the set.');
    expect(await zeroHit({ has_sound: false, has_image: 'false' })).toBe('No artworks matched.');
  });

  it('names has_sound as a condition to drop on both surfaces', async () => {
    emptyResults();
    const result = await search({ has_sound: true, on_view_only: true, artwork_type: 'Painting' });
    const { notice } = structuredOf<SearchRun>(result);
    expect(notice).toBe(
      'No artworks matched. Check filter values with artic_lookup_vocabulary (vocabulary "artwork_type"). Use whole values. Case, apostrophe and dash variants, and repeated spaces are ignored. Drop on_view_only / has_sound to widen the set.',
    );
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it.each([{ year_from: 1500 }, { year_to: 1500 }])(
    'asks to widen the span for %j',
    async (input) => {
      expect(await zeroHit(input)).toContain(
        'Widen year_from/year_to; a work matches when its date span overlaps the range.',
      );
    },
  );

  it('joins every applicable fragment in a stable order', async () => {
    expect(
      await zeroHit({
        query: 'one two three',
        artist: 'A',
        artist_id: 5,
        department: 'D',
        public_domain_only: true,
        year_from: 1900,
      }),
    ).toBe(
      'No artworks matched. Check filter values with artic_lookup_vocabulary (vocabulary "department"). Use whole values. Case, apostrophe and dash variants, and repeated spaces are ignored. Resolve the name with artic_search_artists and pass artist_id instead. Confirm the id with artic_search_artists (ids mode); an agent with no artworks matches nothing. All words must match; try fewer words or quote an exact phrase. Drop public_domain_only to widen the set. Widen year_from/year_to; a work matches when its date span overlaps the range.',
    );
  });

  it.each([
    [
      'recorded',
      'Drop provenance "recorded" to include works whose record carries no provenance text.',
    ],
    [
      'unrecorded',
      'Drop provenance "unrecorded" to include works whose record carries provenance text.',
    ],
  ])('names provenance %s as a condition to drop, on both surfaces', async (provenance, hint) => {
    emptyResults();
    const result = await search({ provenance, limit: 0, year_to: 1945 });
    const { notice } = structuredOf<SearchRun>(result);
    expect(notice).toBe(
      `No artworks matched. Widen year_from/year_to; a work matches when its date span overlaps the range. ${hint}`,
    );
    expect(contentText(result)).toContain(`> ${notice}`);
    expect(await zeroHit({ provenance, acquired_from: 1933 })).toBe(
      `No artworks matched. ${hint} ${ACQUIRED_EXCLUSION}`,
    );
  });

  it('adds no notice for provenance when matches exist, beyond what other filters add', async () => {
    serve(searchEnvelope(rows(2), 2));
    const alone = await search({ provenance: 'unrecorded' });
    expect(structuredOf<SearchRun>(alone)).not.toHaveProperty('notice');
    expect(contentText(alone)).toContain('(id 2)');
    serve(searchEnvelope([], 455));
    expect(
      structuredOf<SearchRun>(
        await search({ provenance: 'unrecorded', limit: 0, acquired_from: 1933 }),
      ).notice,
    ).toBe(
      `Counts only (limit 0); set limit between 1 and 100 to list the matching artworks. ${ACQUIRED_EXCLUSION}`,
    );
  });

  it('gives no zero-hit fragments when matches exist', async () => {
    serve(searchEnvelope(rows(2), 2));
    const out = structuredOf<SearchRun>(await search({ department: 'D', has_image: true }));
    expect(out).not.toHaveProperty('notice');
  });

  describe('has_image rows with no primary image', () => {
    const NO_PRIMARY = (ids: string) =>
      `No primary image for id ${ids}; artic_get_artworks returns a work's alternate views as alt_images.`;
    /** A work whose only image is an alternate; search never reads alt_image_ids, so the row has no image. */
    const altOnly = (id: number) =>
      artworkRecord(id, { image_id: null, thumbnail: null, alt_image_ids: [ALT_IMAGE_ID] });

    it('names them and alt_images on both surfaces, and never fills image from an alternate', async () => {
      serve(searchEnvelope([altOnly(70207)], 1));
      const result = await search({ query: '1950.671', public_domain_only: true, has_image: true });
      const out = structuredOf<SearchRun>(result);
      expect(out.notice).toBe(NO_PRIMARY('70207'));
      expect(contentText(result)).toContain(`> ${NO_PRIMARY('70207')}`);
      expect(out.artworks[0]).not.toHaveProperty('image');
      expect(textOf(result)).not.toContain('**Image (');
    });

    it('lists only the rows without one, in row order, after the paging guidance', async () => {
      serve(searchEnvelope([altOnly(9), artworkRecord(2), altOnly(4)], 30));
      const result = await search({ has_image: true, limit: 3 });
      const out = structuredOf<SearchRun>(result);
      expect(out.notice).toBe(`More matches: call again with page 2. ${NO_PRIMARY('9, 4')}`);
      expect(out.truncated).toBe(true);
      expect(contentText(result)).toContain(NO_PRIMARY('9, 4'));
      expect(out.artworks.map((row) => 'image' in row)).toEqual([false, true, false]);
    });

    it.each([
      ['has_image omitted', {}],
      ['has_image false', { has_image: false }],
      ['has_image "false"', { has_image: 'false' }],
    ])('adds nothing with %s', async (_name, input) => {
      serve(searchEnvelope([altOnly(70207), sparseArtworkRecord(5)], 2));
      const result = await search(input);
      expect(structuredOf<SearchRun>(result)).not.toHaveProperty('notice');
      expect(contentText(result)).not.toContain('No primary image');
    });

    it('adds nothing when every row carries a primary image, or no row is listed', async () => {
      serve(searchEnvelope(rows(2), 2));
      expect(structuredOf<SearchRun>(await search({ has_image: true }))).not.toHaveProperty(
        'notice',
      );
      serve(searchEnvelope([], 573));
      expect(structuredOf<SearchRun>(await search({ has_image: true, limit: 0 })).notice).toBe(
        'Counts only (limit 0); set limit between 1 and 100 to list the matching artworks.',
      );
    });
  });

  it('says acquired filters exclude unrecorded works, on both surfaces, whenever one is set', async () => {
    serve(searchEnvelope(rows(2), 2));
    const result = await search({ acquired_from: 2020 });
    expect(structuredOf<SearchRun>(result).notice).toBe(ACQUIRED_EXCLUSION);
    expect(contentText(result)).toContain(ACQUIRED_EXCLUSION);

    serve(searchEnvelope(rows(10), 25));
    expect(structuredOf<SearchRun>(await search({ acquired_to: 1900 })).notice).toBe(
      `More matches: call again with page 2. ${ACQUIRED_EXCLUSION}`,
    );

    expect(await zeroHit({ acquired_from: 1933, acquired_to: 1945 })).toBe(
      `No artworks matched. ${ACQUIRED_EXCLUSION}`,
    );
  });

  describe('dimension filters notices and descriptions', () => {
    it.each([
      ['height_from only', { height_from: 300 }, HEIGHT_EXCLUSION],
      ['height_to only', { height_to: 20 }, HEIGHT_EXCLUSION],
      ['both height bounds', { height_from: 18, height_to: 22 }, HEIGHT_EXCLUSION],
      ['width_from only', { width_from: 500 }, WIDTH_EXCLUSION],
      ['width_to only', { width_to: 50 }, WIDTH_EXCLUSION],
      ['both width bounds', { width_from: 100, width_to: 110 }, WIDTH_EXCLUSION],
      ['height and width together', { height_from: 100, width_to: 110 }, BOTH_DIMENSIONS_EXCLUSION],
    ])(
      'emits one non-repetitive exclusion notice on hits for %s',
      async (_name, input, expected) => {
        serve(searchEnvelope(rows(2), 2));
        const result = await search(input);
        expect(structuredOf<SearchRun>(result).notice).toBe(expected);
        expect(contentText(result)).toContain(`> ${expected}`);
      },
    );

    it('attaches the exclusion notice after paging and limit: 0 notices with facets', async () => {
      serve(
        searchEnvelope([], 23, {
          aggregations: {
            artwork_type: { buckets: [{ key: 'Painting', doc_count: 7 }], sum_other_doc_count: 0 },
          },
        }),
      );
      const countsOnly = await search({
        on_view_only: true,
        height_from: 300,
        limit: 0,
        facets: ['artwork_type'],
      });
      expect(structuredOf<SearchRun>(countsOnly)).toMatchObject({
        totalCount: 23,
        shown: 0,
        facets: { artwork_type: [{ value: 'Painting', count: 7 }] },
        notice: `Counts only (limit 0); set limit between 1 and 100 to list the matching artworks. ${HEIGHT_EXCLUSION}`,
      });
      expect(contentText(countsOnly)).toContain('Painting (7)');
      expect(contentText(countsOnly)).toContain(HEIGHT_EXCLUSION);

      serve(searchEnvelope(rows(2), 26));
      const paged = await search({
        height_from: 100,
        height_to: 110,
        width_from: 100,
        width_to: 110,
        limit: 2,
      });
      expect(structuredOf<SearchRun>(paged).notice).toBe(
        `More matches: call again with page 2. ${BOTH_DIMENSIONS_EXCLUSION}`,
      );
    });

    it.each([
      [
        'height only',
        { height_from: 300 },
        `No artworks matched. Widen or omit height_from/height_to; indexed values are whole centimetres rounded down. ${HEIGHT_EXCLUSION}`,
      ],
      [
        'width only',
        { width_to: 5 },
        `No artworks matched. Widen or omit width_from/width_to; indexed values are whole centimetres rounded down. ${WIDTH_EXCLUSION}`,
      ],
      [
        'height and width',
        { height_from: 300, width_from: 500 },
        `No artworks matched. Widen or omit height_from/height_to and width_from/width_to; indexed values are whole centimetres rounded down. ${BOTH_DIMENSIONS_EXCLUSION}`,
      ],
    ])(
      'gives zero-hit widening guidance and exclusion notice on both surfaces for %s',
      async (_name, input, expected) => {
        emptyResults();
        const result = await search(input);
        expect(structuredOf<SearchRun>(result).notice).toBe(expected);
        expect(contentText(result)).toContain(`> ${expected}`);
      },
    );

    it('documents whole-cm rounding, diameter fallback, multi-measurement matching, and optional dimensions in schemas', () => {
      const inputSchema = z.toJSONSchema(searchArtworks.input, { io: 'input' }) as {
        properties?: Record<string, Record<string, unknown>>;
      };
      for (const name of ['height_from', 'height_to', 'width_from', 'width_to'] as const) {
        const prop = inputSchema.properties?.[name];
        expect(prop).toMatchObject({
          type: 'integer',
          exclusiveMinimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
        });
        const desc = String(prop?.description ?? '');
        expect(desc).toMatch(/whole centimetres/i);
        expect(desc).toMatch(/20\.3 cm/);
        expect(desc).toMatch(/diameter/i);
        expect(desc).toMatch(/dimensions/);
      }
      expect(searchArtworks.description).toMatch(/height and width/i);
      expect(searchArtworks.enrichment?.notice?.description).toMatch(/size filters/i);
      const outputSchema = z.toJSONSchema(searchArtworks.output);
      expect(outputSchema).toMatchObject({
        properties: {
          artworks: {
            items: {
              properties: {
                dimensions: { type: 'string', description: 'Dimensions as catalogued.' },
              },
            },
          },
        },
      });
      expect(outputSchema).not.toMatchObject({
        properties: {
          artworks: { items: { required: expect.arrayContaining(['dimensions']) } },
        },
      });
    });
  });
});

// --- Rows and facets ------------------------------------------------------------------------

describe('artic_search_artworks rows', () => {
  it('normalizes a full record with constructed URLs and no thumbnail data', async () => {
    serve(searchEnvelope([artworkRecord(7)], 1));
    const result = await search();
    const [row] = structuredOf<SearchRun>(result).artworks;
    expect(row).toEqual({
      id: 7,
      title: 'Synthetic Work 7',
      main_reference_number: '7.1900',
      artist_display: 'Test Artist\nFrench, 1840-1900',
      artist_id: 900,
      date_display: '1890',
      date_start: 1890,
      date_end: 1890,
      medium: 'Oil on canvas',
      dimensions: '10 x 10 cm',
      artwork_type: 'Painting',
      department: 'Painting and Sculpture of Europe',
      place_of_origin: 'France',
      is_public_domain: true,
      is_on_view: false,
      web_url: 'https://www.artic.edu/artworks/7',
      image: {
        url: `${IIIF_URL}/${IMAGE_ID}/full/843,/0/default.jpg`,
        url_large: `${IIIF_URL}/${IMAGE_ID}/full/1686,/0/default.jpg`,
        iiif_info_url: `${IIIF_URL}/${IMAGE_ID}/info.json`,
        alt_text: 'A synthetic landscape',
        width: 3000,
        height: 2400,
        rights: 'public_domain',
      },
    });
    expect(JSON.stringify(result.structuredContent)).not.toMatch(/lqip|base64/);
  });

  // The museum's IIIF server refuses a size above the source, so a row's url is sized by its thumbnail width.
  it('requests a narrower source at its own width, without url_large, on both surfaces', async () => {
    serve(searchEnvelope([artworkRecord(4, { thumbnail: { width: 557, height: 768 } })], 1));
    const result = await search();
    const [row] = structuredOf<SearchRun>(result).artworks;
    const url = `${IIIF_URL}/${IMAGE_ID}/full/557,/0/default.jpg`;
    expect(fieldOf<{ url: string }>(row, 'image').url).toBe(url);
    expect(row?.image).not.toHaveProperty('url_large');
    expect(contentText(result)).toContain(url);
    expect(contentText(result)).not.toContain('1686');
    expect(structuredOf<SearchRun>(result)).not.toHaveProperty('notice');
  });

  it('names a row whose image width is unknown, which keeps the 843 px url, on both surfaces', async () => {
    serve(
      searchEnvelope(
        [
          artworkRecord(1, { thumbnail: { height: 80 } }),
          artworkRecord(2),
          artworkRecord(3, { thumbnail: null }),
        ],
        3,
      ),
    );
    const result = await search();
    const out = structuredOf<SearchRun>(result);
    expect(fieldOf<{ url: string; url_large: string }>(out.artworks[0], 'image')).toMatchObject({
      url: `${IIIF_URL}/${IMAGE_ID}/full/843,/0/default.jpg`,
      url_large: `${IIIF_URL}/${IMAGE_ID}/full/1686,/0/default.jpg`,
    });
    const notice =
      'No width is recorded for the primary image of id 1, 3; the url of each requests 843 px, which the museum refuses for a source narrower than that.';
    expect(out.notice).toBe(notice);
    expect(contentText(result)).toContain(notice);
  });

  it('withholds the large image from an in-copyright work and carries its gallery', async () => {
    serve(searchEnvelope([inCopyrightArtworkRecord(8)], 1));
    const [row] = structuredOf<SearchRun>(await search()).artworks;
    expect(row).toMatchObject({
      is_public_domain: false,
      is_on_view: true,
      gallery: 'Gallery 240',
      image: { rights: 'in_copyright' },
    });
    expect(row?.image).not.toHaveProperty('url_large');
  });

  it('carries only what a sparse record has, without inventing values', async () => {
    serve(searchEnvelope([sparseArtworkRecord(9)], 1));
    const result = await search();
    const [row] = structuredOf<SearchRun>(result).artworks;
    expect(row).toEqual({
      id: 9,
      title: '',
      main_reference_number: '',
      is_public_domain: false,
      is_on_view: false,
      web_url: 'https://www.artic.edu/artworks/9',
    });
    const text = textOf(result);
    expect(text).toContain('## (untitled) (id 9)');
    expect(text).toContain('- **Reference number:** not recorded\n');
    expect(text).toContain('**Public domain:** no · **On view:** no');
    expect(text).not.toContain('Acquisition fiscal year');
    expect(text).not.toContain('**Dimensions:**');
    expect(text).not.toMatch(/undefined|null|NaN/);
  });

  it('carries dimensions on search rows on both surfaces, preserving multiline breaks via inlineSafe', async () => {
    serve(
      searchEnvelope(
        [
          artworkRecord(25743, {
            title: 'The Adoration of the Magi',
            dimensions: 'Diam.: 104.2 cm (41 in.); Framed: Diam.: 127 cm (50 in.)',
          }),
          artworkRecord(105203, {
            title: 'Triptych Window from the Coonley Playhouse, Riverside, Illinois',
            dimensions: MULTI_LINE_VALUES.dimensions,
          }),
          artworkRecord(146989, { title: 'Clown Torture', dimensions: null }),
        ],
        3,
      ),
    );
    const result = await search();
    const [round, triptych, missing] = structuredOf<SearchRun>(result).artworks;
    expect(round?.dimensions).toBe('Diam.: 104.2 cm (41 in.); Framed: Diam.: 127 cm (50 in.)');
    expect(triptych?.dimensions).toBe(MULTI_LINE_VALUES.dimensions);
    expect(missing).not.toHaveProperty('dimensions');
    const text = textOf(result);
    expect(text.match(/\*\*Dimensions:\*\*/g)).toHaveLength(2);
    expect(text).toContain(
      '- **Dimensions:** Diam.: 104.2 cm (41 in.); Framed: Diam.: 127 cm (50 in.)\n',
    );
    expect(markdownBlocks(text)).toContainEqual(
      bulletItem(`Dimensions: ${asLines(MULTI_LINE_VALUES.dimensions)}`),
    );
  });

  it('carries the accession number and acquisition fiscal year on both surfaces, omitting an unrecorded year', async () => {
    serve(
      searchEnvelope(
        [
          artworkRecord(111628, {
            title: 'Nighthawks',
            main_reference_number: '1942.51',
            fiscal_year: 1942,
          }),
          artworkRecord(117266, { main_reference_number: '1992.89', fiscal_year: 1992 }),
          artworkRecord(20684, { main_reference_number: '1964.336', fiscal_year: null }),
        ],
        3,
      ),
    );
    const result = await search({ query: '1942.51' });
    const [nighthawks, other, unrecorded] = structuredOf<SearchRun>(result).artworks;
    expect(nighthawks).toMatchObject({
      main_reference_number: '1942.51',
      acquisition_fiscal_year: 1942,
    });
    expect(other).toMatchObject({
      main_reference_number: '1992.89',
      acquisition_fiscal_year: 1992,
    });
    expect(unrecorded).toMatchObject({ main_reference_number: '1964.336' });
    expect(unrecorded).not.toHaveProperty('acquisition_fiscal_year');
    const text = textOf(result);
    expect(text).toContain(
      '## Nighthawks (id 111628)\n- **Artist:** Test Artist\\\nFrench, 1840-1900 · artist_id 900\n- **Date:** 1890 · start 1890 · end 1890\n- **Reference number:** 1942.51 · **Acquisition fiscal year:** 1942\n',
    );
    expect(text).toContain('- **Reference number:** 1992.89 · **Acquisition fiscal year:** 1992\n');
    expect(text).toContain('- **Reference number:** 1964.336\n');
  });

  it('drops placeholder years and keeps the display date', async () => {
    serve(searchEnvelope([placeholderYearArtworkRecord(10)], 1));
    const result = await search();
    const [row] = structuredOf<SearchRun>(result).artworks;
    expect(row).toMatchObject({ date_display: 'Dates unknown' });
    expect(row).not.toHaveProperty('date_start');
    expect(row).not.toHaveProperty('date_end');
    expect(textOf(result)).toContain('- **Date:** Dates unknown');
    expect(textOf(result)).not.toContain('5000001');
  });

  it('reads the IIIF base from the envelope, and falls back when it is missing or off-host', async () => {
    serve(searchEnvelope([artworkRecord(1)], 1, { iiifUrl: 'https://www.artic.edu/iiif/3' }));
    const [custom] = structuredOf<SearchRun>(await search()).artworks;
    expect(fieldOf<{ url: string }>(custom, 'image').url).toBe(
      `https://www.artic.edu/iiif/3/${IMAGE_ID}/full/843,/0/default.jpg`,
    );
    for (const iiifUrl of [null, 'https://iiif.example.test/v2', 'javascript:alert(1)']) {
      serve(searchEnvelope([artworkRecord(1)], 1, { iiifUrl }));
      const [fallback] = structuredOf<SearchRun>(await search()).artworks;
      expect(fieldOf<{ url: string }>(fallback, 'image').url).toBe(
        `${IIIF_URL}/${IMAGE_ID}/full/843,/0/default.jpg`,
      );
    }
  });

  it('returns an empty license text when the envelope carries none', async () => {
    serve(searchEnvelope([], 0, { license: null }));
    expect(structuredOf<SearchRun>(await search()).license_text).toBe('');
  });
});

describe('artic_search_artworks facets', () => {
  const facetAggregations = {
    department: {
      buckets: [
        { key: 'Prints and Drawings', doc_count: 40 },
        { key: 'Textiles', doc_count: 2 },
      ],
      sum_other_doc_count: 0,
    },
    artist: {
      buckets: [
        {
          key: 900,
          doc_count: 5,
          label: {
            hits: {
              hits: [
                { _source: { artist_ids: [899, 900], artist_titles: ['Other', 'Test Artist'] } },
              ],
            },
          },
        },
        {
          key: 901,
          doc_count: 3,
          label: { hits: { hits: [{ _source: { artist_title: null } }] } },
        },
        { key: 902, doc_count: 1, label: { hits: { hits: [] } } },
      ],
      sum_other_doc_count: 0,
    },
  };

  it('returns only the requested facets, with numeric artist keys as ids and names when known', async () => {
    serve(searchEnvelope(rows(1), 50, { aggregations: facetAggregations }));
    const out = structuredOf<SearchRun>(await search({ facets: ['department', 'artist'] }));
    expect(out.facets).toEqual({
      department: [
        { value: 'Prints and Drawings', count: 40 },
        { value: 'Textiles', count: 2 },
      ],
      artist: [
        { artist_id: 900, count: 5, name: 'Test Artist' },
        { artist_id: 901, count: 3 },
        { artist_id: 902, count: 1 },
      ],
    });
  });

  it('omits facets entirely when none were requested', async () => {
    serve(searchEnvelope(rows(1), 1, { aggregations: facetAggregations }));
    expect(structuredOf<SearchRun>(await search())).not.toHaveProperty('facets');
  });

  it('returns an empty list for a requested facet with no values', async () => {
    serve(
      searchEnvelope(rows(1), 1, {
        aggregations: { style: { buckets: [], sum_other_doc_count: 0 } },
      }),
    );
    const result = await search({ facets: ['style'] });
    expect(structuredOf<SearchRun>(result).facets).toEqual({ style: [] });
    expect(textOf(result)).toMatch(/### style\nNo values\./);
  });

  it('fails a response missing a requested facet rather than reporting it empty', async () => {
    serve(searchEnvelope(rows(1), 1));
    const result = await search({ facets: ['style'] });
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(textOf(result)).toContain('not the expected JSON envelope');
  });

  it('renders every facet value, count, and artist id that structuredContent carries', async () => {
    serve(searchEnvelope(rows(1), 50, { aggregations: facetAggregations }));
    const result = await search({ facets: ['department', 'artist'] });
    const text = textOf(result);
    expect(text).toContain('### department');
    expect(text).toContain('- Prints and Drawings (40)');
    expect(text).toContain('- Textiles (2)');
    expect(text).toContain('### artist');
    expect(text).toContain('- Test Artist · artist_id 900 (5)');
    expect(text).toContain('- (name not recorded) · artist_id 901 (3)');
    expect(text).toContain('- (name not recorded) · artist_id 902 (1)');
  });

  it('escapes hostile facet values and artist names in the rendering only', async () => {
    serve(
      searchEnvelope(rows(1), 5, {
        aggregations: {
          subject: { buckets: [{ key: HOSTILE_INLINE, doc_count: 2 }], sum_other_doc_count: 0 },
          artist: {
            buckets: [
              {
                key: 5,
                doc_count: 1,
                label: {
                  hits: {
                    hits: [
                      { _source: { artist_ids: [4, 5], artist_titles: ['Other', HOSTILE_INLINE] } },
                    ],
                  },
                },
              },
            ],
            sum_other_doc_count: 0,
          },
        },
      }),
    );
    const result = await search({ facets: ['subject', 'artist'] });
    const text = textOf(result);
    expect(text).toContain(`- ${HOSTILE_INLINE_RENDERED} (2)`);
    expect(text).toContain(`- ${HOSTILE_INLINE_RENDERED} · artist_id 5 (1)`);
    const blocks = markdownBlocks(text);
    expect(blocks).toContainEqual(bulletItem(`${HOSTILE_INLINE_TEXT} (2)`));
    expect(blocks).toContainEqual(bulletItem(`${HOSTILE_INLINE_TEXT} · artist_id 5 (1)`));
    expect(hasNoUnsafeCharacters(text)).toBe(true);
    const out = structuredOf<SearchRun>(result);
    expect(out.facets?.subject).toEqual([{ value: HOSTILE_INLINE, count: 2 }]);
  });

  it('returns the requested gallery and theme facet rows on both surfaces and omits the rest', async () => {
    const fetchFake = serve(
      searchEnvelope([], 29, {
        aggregations: {
          gallery: {
            buckets: [
              { key: 'Gallery 243', doc_count: 18 },
              { key: 'Gallery 240', doc_count: 7 },
              { key: 'Gallery 201', doc_count: 3 },
              { key: 'Gallery 225', doc_count: 1 },
            ],
            sum_other_doc_count: 0,
          },
          theme: {
            buckets: [
              { key: 'Essentials', doc_count: 3 },
              { key: 'Save Ferris', doc_count: 3 },
            ],
            sum_other_doc_count: 0,
          },
        },
      }),
    );
    const result = await search({
      artist_id: 35809,
      on_view_only: true,
      limit: 0,
      facets: ['gallery', 'theme'],
    });
    const out = structuredOf<SearchRun>(result);
    expect(out.totalCount).toBe(29);
    expect(out.facets).toEqual({
      gallery: [
        { value: 'Gallery 243', count: 18 },
        { value: 'Gallery 240', count: 7 },
        { value: 'Gallery 201', count: 3 },
        { value: 'Gallery 225', count: 1 },
      ],
      theme: [
        { value: 'Essentials', count: 3 },
        { value: 'Save Ferris', count: 3 },
      ],
    });
    expect(Object.keys(bodyOf(fetchFake).aggs as object)).toEqual(['gallery', 'theme']);
    const text = textOf(result);
    expect(text).toMatch(
      /### theme\n- Essentials \(3\)\n- Save Ferris \(3\)\n\n### gallery\n- Gallery 243 \(18\)\n- Gallery 240 \(7\)\n- Gallery 201 \(3\)\n- Gallery 225 \(1\)/,
    );
    for (const absent of ['material', 'technique', 'department', 'artist']) {
      expect(text).not.toContain(`### ${absent}`);
    }
  });

  it('names all eleven facets in the input schema and describes each new facet output', () => {
    expect(z.toJSONSchema(searchArtworks.input, { io: 'input' })).toMatchObject({
      properties: {
        facets: {
          description: expect.stringContaining(
            'department, artwork_type, style, subject, classification, material, technique, theme, place_of_origin, gallery, artist.',
          ),
        },
      },
    });
    /** A facet output schema: its scope sentence, and the pass-back rule on each value. */
    const facetSchema = (name: string, scope: string) => ({
      description: expect.stringContaining(scope),
      items: {
        properties: {
          value: {
            description: expect.stringContaining(`pass it back verbatim as the ${name} filter`),
          },
        },
      },
    });
    expect(z.toJSONSchema(searchArtworks.output)).toMatchObject({
      properties: {
        facets: {
          properties: {
            material: facetSchema('material', 'counts overlap'),
            technique: facetSchema('technique', 'counts overlap'),
            theme: facetSchema('theme', 'counts overlap'),
            gallery: facetSchema('gallery', 'Only works on view carry a gallery'),
          },
        },
      },
    });
  });
});

// --- format() --------------------------------------------------------------------------------

describe('artic_search_artworks format', () => {
  it('renders every row id, title, web URL, image URL, and the paging state from structuredContent', async () => {
    serve(searchEnvelope([artworkRecord(7), inCopyrightArtworkRecord(8)], 30));
    const result = await search({ limit: 2 });
    const out = structuredOf<SearchRun>(result);
    const text = textOf(result);
    expect(text).toContain('# Artworks (2 on this page)');
    expect(text).toContain(`**Page:** ${out.page}`);
    expect(text).toContain(`**Sort applied:** ${out.sort_applied}`);
    expect(text).toContain('**More matches:** yes');
    expect(text).toContain(`**Next page:** ${out.next_page}`);
    for (const artwork of out.artworks) {
      expect(text).toContain(`(id ${artwork.id})`);
      expect(text).toContain(String(artwork.title));
      expect(text).toContain(String(artwork.web_url));
      expect(text).toContain((artwork.image as { url: string }).url);
    }
    expect(text).toContain('**Gallery:** Gallery 240');
    expect(text).toContain('## License');
    expect(markdownText(text)).toContain(out.license_text);
    expect(text).toContain('Image (public_domain)');
    expect(text).toContain('Image (in_copyright)');
  });

  it('equals the format() of the structured output', async () => {
    serve(searchEnvelope(rows(2), 2));
    const result = await search();
    const { totalCount, truncated, shown, cap, notice, ...output } =
      structuredOf<SearchRun>(result);
    void [totalCount, truncated, shown, cap, notice];
    expect(searchArtworks.format?.(output as never)).toEqual([
      { type: 'text', text: textOf(result) },
    ]);
  });

  it('says there are no rows on an empty page', async () => {
    emptyResults();
    expect(textOf(await search())).toContain('No artwork rows on this page.');
  });

  it('percent-encodes brackets in printed URLs and leaves structuredContent untouched', async () => {
    serve(searchEnvelope([artworkRecord(1)], 1, { iiifUrl: 'https://www.artic.edu/iiif/a[1]' }));
    const result = await search();
    const text = textOf(result);
    expect(text).toContain(
      `(<https://www.artic.edu/iiif/a[1]/${IMAGE_ID}/full/843,/0/default.jpg>)`,
    );
    expect(markdownHtml(text)).toContain('<img src="https://www.artic.edu/iiif/a%5B1%5D/');
    const [row] = structuredOf<SearchRun>(result).artworks;
    expect(fieldOf<{ url: string }>(row, 'image').url).toContain('a[1]');
  });

  it('keeps hostile upstream text out of inline markdown slots and structuredContent verbatim', async () => {
    serve(
      searchEnvelope(
        [
          artworkRecord(1, {
            title: 'Study&#13;&#10;# Injected title &lt;x&gt; [y]',
            artist_display: HOSTILE_INLINE,
            medium_display: HOSTILE_INLINE,
            dimensions: HOSTILE_INLINE,
            artwork_type_title: HOSTILE_INLINE,
            department_title: HOSTILE_INLINE,
            place_of_origin: HOSTILE_INLINE,
            gallery_title: HOSTILE_INLINE,
            date_display: HOSTILE_INLINE,
            thumbnail: { width: 1, height: 1, alt_text: HOSTILE_INLINE },
          }),
        ],
        1,
        { license: 'License one\r\n# Fake heading\r\n\r\nLicense three' },
      ),
    );
    const result = await search();
    const text = textOf(result);
    const [row] = structuredOf<SearchRun>(result).artworks;

    expect(text).toContain('## Study # Injected title \\<x> \\[y\\] (id 1)');
    expect(text).toContain(`- **Artist:** ${HOSTILE_INLINE_RENDERED} · artist_id 900`);
    expect(text).toContain(`- **Date:** ${HOSTILE_INLINE_RENDERED} · start 1890 · end 1890`);
    expect(text).toContain(`- **Medium:** ${HOSTILE_INLINE_RENDERED}`);
    expect(text).toContain(`- **Dimensions:** ${HOSTILE_INLINE_RENDERED}`);
    expect(text).toContain(`- **Type:** ${HOSTILE_INLINE_RENDERED}`);
    expect(text).toContain(`- **Department:** ${HOSTILE_INLINE_RENDERED}`);
    expect(text).toContain(`- **Place of origin:** ${HOSTILE_INLINE_RENDERED}`);
    expect(text).toContain(`**Gallery:** ${HOSTILE_INLINE_RENDERED}`);
    expect(text).toContain(`- **Image alt text:** ${HOSTILE_INLINE_RENDERED}`);
    expect(hasNoUnsafeCharacters(text)).toBe(true);
    expect(text.split('\n').filter((line) => line.startsWith('# '))).toEqual([
      '# Artworks (1 on this page)',
    ]);
    const blocks = markdownBlocks(text);
    expect(blocks.filter((block) => block.type === 'heading').map((block) => block.text)).toEqual([
      'Artworks (1 on this page)',
      'Study # Injected title <x> [y] (id 1)',
      'License',
    ]);
    for (const line of [
      `Artist: ${HOSTILE_INLINE_TEXT} · artist_id 900`,
      `Date: ${HOSTILE_INLINE_TEXT} · start 1890 · end 1890`,
      `Medium: ${HOSTILE_INLINE_TEXT}`,
      `Dimensions: ${HOSTILE_INLINE_TEXT}`,
      `Public domain: yes · On view: no · Gallery: ${HOSTILE_INLINE_TEXT}`,
      `Image alt text: ${HOSTILE_INLINE_TEXT}`,
    ]) {
      expect(blocks).toContainEqual(bulletItem(line));
    }

    const licenseLines = text.slice(text.indexOf('## License')).split('\n').slice(1);
    expect(licenseLines).toEqual(['> License one', '> \\# Fake heading', '>', '> License three']);

    expect(row?.title).toBe('Study\n# Injected title <x> [y]');
    expect(row?.artist_display).toBe(HOSTILE_INLINE);
    expect(row?.medium).toBe(HOSTILE_INLINE);
    expect(row?.dimensions).toBe(HOSTILE_INLINE);
    expect(fieldOf<{ alt_text: string }>(row, 'image').alt_text).toBe(HOSTILE_INLINE);
    expect(structuredOf<SearchRun>(result).license_text).toBe(
      'License one\r\n# Fake heading\r\n\r\nLicense three',
    );
  });
});

// --- Response size ----------------------------------------------------------------------------

describe('artic_search_artworks response size', () => {
  it('returns a full page of 100 of the heaviest catalog rows whole, with seven facets', async () => {
    expect(
      z.toJSONSchema(searchArtworks.input, { io: 'input' }).properties?.limit,
    ).not.toHaveProperty('maximum');
    const upstreamRows = heaviestArtworkRows(100);
    const fetchFake = serve(
      searchEnvelope(upstreamRows, 5000, { aggregations: longestFacetAggregations() }),
    );
    const result = await search({
      limit: 1000,
      facets: [
        'department',
        'artwork_type',
        'style',
        'subject',
        'classification',
        'place_of_origin',
        'artist',
      ],
    });
    const out = structuredOf<SearchRun>(result);
    expect(out).toMatchObject({ shown: 100, cap: 100, next_page: 2 });
    expect(out.notice).toContain('Applied limit 100 to requested limit 1000');
    expect(contentText(result)).toContain('Applied limit 100 to requested limit 1000');
    expect(bodyOf(fetchFake)).toMatchObject({ limit: 100 });
    expect(out.artworks.map((artwork) => artwork.artist_display)).toEqual(
      upstreamRows.map((row) => row.artist_display),
    );
    expect(Object.values(out.facets ?? {}).every((values) => values.length === 15)).toBe(true);
    const text = textOf(result);
    for (const row of upstreamRows) expect(text).toContain(`(id ${row.id})`);
  });
});

// --- Upstream failures --------------------------------------------------------------------------

describe('artic_search_artworks upstream failures', () => {
  it.each(UPSTREAM_FAILURES)(
    'maps $name',
    async ({ responder, options, code, reason, forbidden }) => {
      installAicService(scriptedFetch(responder), options);
      const result = await search({ query: 'water' });
      const error = errorOf(result);
      expect(error.code).toBe(code);
      if (reason) {
        const hint = recoveryFor(searchArtworks, reason);
        expect(error.data.reason).toBe(reason);
        expect(error.data.recovery?.hint).toBe(hint);
        expect(textOf(result)).toContain(`Recovery: ${hint}`);
      }
      for (const leak of forbidden ?? []) {
        expect(JSON.stringify(result)).not.toContain(leak);
      }
    },
  );

  it('surfaces cancellation as RequestCancelled rather than a service failure', async () => {
    const controller = new AbortController();
    const fetchFake = installAicService(scriptedFetch(hangingResponder));
    const pending = runToolContract(
      searchArtworks,
      { query: 'water' },
      {
        context: { signal: controller.signal },
      },
    );
    await vi.waitFor(() => expect(fetchFake).toHaveBeenCalledTimes(1));
    controller.abort(new DOMException('cancelled by caller', 'AbortError'));
    expect(errorOf(await pending).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('declares the contract reasons with their codes', () => {
    expect(searchArtworks.errors?.map((entry) => [entry.reason, entry.code])).toEqual([
      ['query_without_terms', JsonRpcErrorCode.ValidationError],
      ['artist_without_terms', JsonRpcErrorCode.ValidationError],
      ['history_without_terms', JsonRpcErrorCode.ValidationError],
      ['conflicting_provenance', JsonRpcErrorCode.ValidationError],
      ['page_beyond_window', JsonRpcErrorCode.ValidationError],
      ['invalid_year_range', JsonRpcErrorCode.ValidationError],
      ['conflicting_acquisition_year', JsonRpcErrorCode.ValidationError],
      ['invalid_dimension_range', JsonRpcErrorCode.ValidationError],
      ['rate_limited', JsonRpcErrorCode.RateLimited],
      ['request_blocked', JsonRpcErrorCode.Forbidden],
      ['upstream_rejected_query', JsonRpcErrorCode.InternalError],
    ]);
  });
});

describe('artic_search_artworks past the 2,048-byte GET limit', () => {
  /** A 115-character query, five filters, and seven facets: 2,345 bytes as a GET query string. */
  const LONG_SEARCH = {
    query:
      'portrait of a woman seated in a garden with flowers and a small dog beside her in the afternoon light near a river',
    department: 'Painting and Sculpture of Europe',
    artwork_type: 'Painting',
    style: 'Impressionism',
    classification: 'oil on canvas',
    place_of_origin: 'france',
    facets: [
      'department',
      'artwork_type',
      'style',
      'subject',
      'classification',
      'place_of_origin',
      'artist',
    ],
    limit: 12,
  };

  /** The query string the search would carry as a GET. */
  const getBytes = (fetchFake: FetchFake) =>
    new URLSearchParams({ params: String(searchCallOf(fetchFake).init.body) }).toString().length;

  it('posts the search past the firewall and returns its results on both surfaces', async () => {
    const aggregations = Object.fromEntries(
      LONG_SEARCH.facets.map((name) => [name, { buckets: [], sum_other_doc_count: 0 }]),
    );
    const fetchFake = installAicService(
      scriptedFetch(behindFirewall(jsonResponder(searchEnvelope(rows(2), 2, { aggregations })))),
    );
    const result = await search(LONG_SEARCH);
    const out = structuredOf<SearchRun>(result);
    expect(out).toMatchObject({ totalCount: 2, shown: 2, sort_applied: 'relevance' });
    expect(out.artworks.map((artwork) => artwork.id)).toEqual([1, 2]);
    expect(out.facets).toHaveProperty('department', []);
    const text = textOf(result);
    expect(text).toContain('# Artworks (2 on this page)');
    for (const artwork of out.artworks) expect(text).toContain(`(id ${artwork.id})`);
    const sent = searchCallOf(fetchFake);
    expect(sent.method).toBe('POST');
    expect(getBytes(fetchFake)).toBe(2389);
    expect(sent.body).toMatchObject({ q: LONG_SEARCH.query, limit: 12 });
    expect(Object.keys(sent.body.aggs as object)).toHaveLength(7);
  });

  const wideSearch = (casePairs: number) => ({
    ...Object.fromEntries(
      VOCABULARY_FILTERS.map((name, i) => [name, (i < casePairs ? 'Ä' : '水').repeat(120)]),
    ),
    artist: `水 and ${'水'.repeat(114)}`,
    artist_id: 998877,
    year_from: -7000,
    year_to: 1995,
    acquired_from: 1900,
    acquired_to: 1995,
    acquisition_year: 'recorded',
    height_from: 100,
    height_to: 300,
    width_from: 100,
    width_to: 500,
    provenance: 'unrecorded',
    has_sound: true,
    has_image: true,
    public_domain_only: true,
    on_view_only: true,
    limit: 100,
    page: 10,
  });

  it('posts all ten 120-character filters with dash classes, multibyte text and a firm credit', async () => {
    const fetchFake = installAicService(
      scriptedFetch(behindFirewall(jsonResponder(searchEnvelope([], 0)))),
    );
    const result = await search({
      ...wideSearch(0),
      theme: '–'.repeat(120),
      subject: '水’'.repeat(60),
    });
    const sent = searchCallOf(fetchFake);
    expect(sent.method).toBe('POST');
    expect(Buffer.byteLength(String(sent.init.body))).toBeLessThan(POST_BODY_LIMIT);
    expect(JSON.stringify(sent.body)).toContain('[-‐‑–—]'.repeat(120));
    expect(JSON.stringify(sent.body)).toContain("水['‘’]".repeat(60));
    expect(JSON.stringify(sent.body)).toContain('artist_titles.keyword');
    expect(structuredOf<SearchRun>(result)).toMatchObject({ totalCount: 0 });
    expect(contentText(result)).toContain('No artworks matched');
  });

  it('keeps every filter, facet and ranking term when a credit fills the POST body', async () => {
    const facets = [...VOCABULARY_FILTERS, 'artist'];
    const aggregations = Object.fromEntries(
      facets.map((name) => [name, { buckets: [], sum_other_doc_count: 0 }]),
    );
    const fetchFake = installAicService(
      scriptedFetch(behindFirewall(jsonResponder(searchEnvelope([], 0, { aggregations })))),
    );
    const query = '水'.repeat(200);
    const input = { ...wideSearch(1), query, facets };
    const { artist } = input;
    const result = await search(input);
    expect(structuredOf<SearchRun>(result)).toMatchObject({ totalCount: 0, artworks: [] });
    expect(contentText(result)).toContain('No artworks matched');
    const sent = searchCallOf(fetchFake);
    expect(sent.method).toBe('POST');
    expect(Buffer.byteLength(String(sent.init.body))).toBeLessThan(POST_BODY_LIMIT);
    const url = new URL(sent.url);
    expect(url.search.length - 1).toBeLessThanOrEqual(2048);
    const options = JSON.parse(url.searchParams.get('params') ?? 'null');
    expect(options).toMatchObject({ fields: FIELDS, page: 10, limit: 100 });
    expect(Object.keys(options.aggs)).toEqual(facets);
    expect(sent.body).toMatchObject({
      q: query,
      query: {
        bool: {
          must: [{ simple_query_string: { query } }],
          filter: expect.arrayContaining([
            {
              bool: {
                should: [
                  { match: { artist_titles: { query: artist, operator: 'and' } } },
                  {
                    regexp: {
                      'artist_titles.keyword': expect.objectContaining({ case_insensitive: true }),
                    },
                  },
                ],
              },
            },
            { term: { artist_ids: 998877 } },
          ]),
        },
      },
    });
    await search(input);
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });

  it.each([0, 2])(
    'never guesses a result when the filters alone exceed the POST limit (superset %i)',
    async (total) => {
      const fetchFake = installAicService(
        scriptedFetch(behindFirewall(jsonResponder(searchEnvelope([], total)))),
      );
      const result = await search(wideSearch(7));
      const sent = searchCallOf(fetchFake);
      expect(
        sent.body.limit ?? JSON.parse(new URL(sent.url).searchParams.get('params') ?? '{}').limit,
      ).toBe(0);
      if (total === 0) {
        expect(structuredOf<SearchRun>(result)).toMatchObject({ totalCount: 0, artworks: [] });
        expect(contentText(result)).toContain('No artworks matched');
        expect(fetchFake).toHaveBeenCalledTimes(1);
      } else {
        expect(errorOf(result).data.reason).toBe('request_blocked');
        expect(contentText(result)).toContain('Recovery:');
        expect(fetchFake).toHaveBeenCalledTimes(2);
      }
    },
  );

  it('surfaces an unreadable oversized-search count instead of reporting no matches', async () => {
    const fetchFake = installAicService(scriptedFetch(jsonResponder({ data: [] })));
    const result = await search(wideSearch(7));
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(result.structuredContent).toMatchObject({ error: { data: { retryAttempts: 3 } } });
    expect(result.structuredContent).not.toHaveProperty('totalCount');
    expect(contentText(result)).toContain('unreadable response');
    expect(fetchFake).toHaveBeenCalledTimes(3);
  });

  it('reports markup in a posted search as request_blocked with its recovery', async () => {
    const fetchFake = installAicService(
      scriptedFetch(behindFirewall(jsonResponder(searchEnvelope([], 0)))),
    );
    const result = await search({ ...LONG_SEARCH, query: `${LONG_SEARCH.query} <b>light</b>` });
    const error = errorOf(result);
    const hint = recoveryFor(searchArtworks, 'request_blocked');
    expect(error.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(error.data.reason).toBe('request_blocked');
    expect(error.data.recovery?.hint).toBe(hint);
    expect(textOf(result)).toContain(`Recovery: ${hint}`);
    expect(fetchFake).toHaveBeenCalledTimes(1);
    expect(searchCallOf(fetchFake).method).toBe('POST');
  });

  it('surfaces cancellation of a posted search as RequestCancelled, not a result', async () => {
    const controller = new AbortController();
    const fetchFake = installAicService(scriptedFetch(hangingResponder));
    const pending = runToolContract(searchArtworks, LONG_SEARCH as never, {
      context: { signal: controller.signal },
    });
    await vi.waitFor(() => expect(fetchFake).toHaveBeenCalledTimes(1));
    controller.abort(new DOMException('cancelled by caller', 'AbortError'));
    expect(errorOf(await pending).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(searchCallOf(fetchFake).method).toBe('POST');
  });
});
