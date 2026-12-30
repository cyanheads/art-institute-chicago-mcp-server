/**
 * @fileoverview Tests for the `artic_search_exhibitions` tool driven through a
 * real `AicService` over a fake `fetch`: input normalization and the request it
 * builds (`when`, date overlap, sort), the date-range guard, pagination and
 * window caps, zero-hit guidance, row normalization, enrichment on the
 * zero-result and under-cap pages, upstream failure classes, and `format()`
 * safety.
 * @module tests/tools/search-exhibitions.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchExhibitions } from '@/mcp-server/tools/definitions/search-exhibitions.tool.js';
import { SEARCH_PREFERENCE } from '@/services/aic/aic-client.js';
import { disposeAicService, getAicService } from '@/services/aic/aic-service.js';
import { WINDOW_NOTICE } from '@/services/aic/aic-text.js';
import {
  artworkParams,
  barrier,
  behindFirewall,
  EXHIBITION_WHEN_FILTERS,
  exhibitionFromClause,
  exhibitionToClause,
  hangingResponder,
  idSearchesOf,
  jsonResponder,
  networkErrorResponder,
  numberedSearch,
  type Responder,
  routedFetch,
  scriptedFetch,
  searchBodyOf,
  TEXTS,
  textResponder,
  urlOfCall,
} from '../fixtures/aic-service-kit.js';
import {
  errorOf,
  fieldOf,
  HOSTILE_INLINE,
  HOSTILE_INLINE_RENDERED,
  HOSTILE_INLINE_TEXT,
  hasNoUnsafeCharacters,
  installAicService,
  structuredOf,
  textOf,
  UPSTREAM_FAILURES,
} from '../fixtures/aic-tool-kit.js';
import {
  API_INVALID_LIMIT_BODY,
  API_INVALID_RESULTS_BODY,
  API_NOT_FOUND_BODY,
  ARTWORK_LICENSE,
  EDGE_BLOCK_HTML,
  ES_BAD_REQUEST_TEXT,
  exhibitionRecord,
  IIIF_URL,
  IMAGE_ID,
  searchEnvelope,
  textRecord,
  textUuid,
} from '../fixtures/aic-upstream.js';
import { bulletItem, markdownBlocks, markdownHtml, markdownText } from '../fixtures/markdown.js';

interface ExhibitionsRun {
  cap: number;
  exhibitions: Record<string, unknown>[];
  has_more: boolean;
  license_text: string;
  next_page?: number;
  notice?: string;
  page: number;
  shown: number;
  sort_applied: string;
  totalCount: number;
  truncated: boolean;
  when_applied: string;
}

type FetchFake = ReturnType<typeof scriptedFetch>;

const FIELDS =
  'id,title,status,aic_start_at,aic_end_at,gallery_id,gallery_title,short_description,web_url,image_id,image_url,artwork_ids,artist_ids,is_featured,document_ids';

afterEach(() => {
  disposeAicService();
  vi.useRealTimers();
});

const rows = (count: number, from = 1) =>
  Array.from({ length: count }, (_, index) => exhibitionRecord(from + index));

/** Installs a service whose every call answers `body`; returns the fetch fake. */
function serve(body: unknown): FetchFake {
  return installAicService(scriptedFetch(jsonResponder(body)));
}

const emptyResults = () => serve(searchEnvelope([], 0));

const bodyOf = (fetchFake: FetchFake, call = 0) => searchBodyOf(urlOfCall(fetchFake, call));

const filtersOf = (fetchFake: FetchFake, call = 0): unknown[] => {
  const query = bodyOf(fetchFake, call).query as { bool?: { filter?: unknown[] } } | undefined;
  return query?.bool?.filter ?? [];
};

const mustOf = (fetchFake: FetchFake, call = 0): unknown[] => {
  const query = bodyOf(fetchFake, call).query as { bool?: { must?: unknown[] } } | undefined;
  return query?.bool?.must ?? [];
};

const search = (input: Record<string, unknown> = {}) =>
  runToolContract(searchExhibitions, input as never);

// --- Request building -----------------------------------------------------------------------

describe('artic_search_exhibitions request', () => {
  it('sends both exact exhibition relationship filters with text/date conditions', async () => {
    const fetchFake = emptyResults();
    const result = await search({
      artwork_id: 16568,
      artist_id: 35809,
      query: 'Monet',
      date_from: '2020-01-01',
      date_to: '2020-12-31',
    });
    expect(filtersOf(fetchFake)).toEqual([
      exhibitionFromClause('2020-01-01'),
      exhibitionToClause('2020-12-31'),
      { term: { artwork_ids: 16568 } },
      { term: { artist_ids: 35809 } },
    ]);
    const out = structuredOf<ExhibitionsRun>(result);
    expect(out.notice).toContain('artwork_id 16568');
    expect(out.notice).toContain('artist_id 35809');
    expect(out.notice).toContain('Remove');
    expect(
      result.content.some(
        (block) => block.type === 'text' && block.text.includes(out.notice ?? 'missing'),
      ),
    ).toBe(true);
  });

  it.each(['artwork_id', 'artist_id'])('rejects malformed %s before upstream', async (key) => {
    for (const value of [0, -1, 1.5, '016568', 'bad', Number.MAX_SAFE_INTEGER + 1]) {
      const fetchFake = emptyResults();
      const result = await search({ [key]: value });
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(textOf(result)).toContain(key);
      expect(fetchFake).not.toHaveBeenCalled();
    }
  });

  it.each(['artwork_id', 'artist_id'])(
    'sends an individual %s and explains zero recorded matches',
    async (key) => {
      const fetchFake = emptyResults();
      const result = await search({ [key]: 999999999 });
      expect(filtersOf(fetchFake)).toEqual([
        { term: { [key === 'artwork_id' ? 'artwork_ids' : 'artist_ids']: 999999999 } },
      ]);
      const out = structuredOf<ExhibitionsRun>(result);
      expect(out.exhibitions).toEqual([]);
      expect(out.notice).toContain(`${key} 999999999`);
      expect(out.notice).toContain('recorded relationships');
      expect(out.notice).toContain('Remove');
    },
  );
  it('keeps listed relationships and output on a later page', async () => {
    const fetchFake = serve(
      searchEnvelope(
        [
          exhibitionRecord(9036, {
            artwork_ids: [16568],
            artwork_titles: ['Water Lilies'],
            artist_ids: [35809],
          }),
        ],
        2,
      ),
    );
    const result = await search({ page: 2, limit: 1, include_artwork_titles: true });
    const out = structuredOf<ExhibitionsRun>(result);
    expect(out.exhibitions[0]).toMatchObject({
      artist_ids: [35809],
      artworks: [{ id: 16568, title: 'Water Lilies' }],
    });
    expect(out.has_more).toBe(false);
    expect(textOf(result)).toContain('Water Lilies (id 16568)');
    expect(bodyOf(fetchFake)).toMatchObject({ page: 2, limit: 1 });
  });
  it('sorts newest-first with no query, sending paging and the field allowlist only', async () => {
    const fetchFake = emptyResults();
    const out = structuredOf<ExhibitionsRun>(await search());
    expect(bodyOf(fetchFake)).toEqual({
      sort: [{ aic_start_at: { order: 'desc' } }],
      page: 1,
      limit: 10,
      fields: FIELDS,
      preference: SEARCH_PREFERENCE,
    });
    expect(out).toMatchObject({ when_applied: 'any', sort_applied: 'start_desc' });
  });

  it('ranks by relevance with a query, keeping q and a must clause and no explicit sort', async () => {
    const fetchFake = emptyResults();
    const out = structuredOf<ExhibitionsRun>(await search({ query: '  impressionist  prints ' }));
    const body = bodyOf(fetchFake);
    expect(body.q).toBe('impressionist prints');
    expect(body).not.toHaveProperty('sort');
    expect(mustOf(fetchFake)).toEqual([
      {
        simple_query_string: { query: 'impressionist  prints', default_operator: 'and' },
      },
    ]);
    expect(out.sort_applied).toBe('relevance');
  });

  it('leaves stop words out of the must clause and keeps them in q', async () => {
    const fetchFake = emptyResults();
    await search({ query: 'Monet and Chicago' });
    expect(bodyOf(fetchFake).q).toBe('Monet and Chicago');
    expect(mustOf(fetchFake)).toEqual([
      { simple_query_string: { query: 'Monet Chicago', default_operator: 'and' } },
    ]);
  });

  it.each([
    ['start_asc', 'asc'],
    ['start_desc', 'desc'],
  ] as const)(
    'sorts %s by opening date, dropping q but keeping the text filter',
    async (sort, order) => {
      const fetchFake = emptyResults();
      const out = structuredOf<ExhibitionsRun>(await search({ query: 'prints', sort }));
      const body = bodyOf(fetchFake);
      expect(body.sort).toEqual([{ aic_start_at: { order } }]);
      expect(body).not.toHaveProperty('q');
      expect(mustOf(fetchFake)).toHaveLength(1);
      expect(out.sort_applied).toBe(sort);
    },
  );

  it('treats relevance without a query as start_desc', async () => {
    const fetchFake = emptyResults();
    const out = structuredOf<ExhibitionsRun>(await search({ sort: 'relevance' }));
    expect(bodyOf(fetchFake).sort).toEqual([{ aic_start_at: { order: 'desc' } }]);
    expect(bodyOf(fetchFake)).not.toHaveProperty('q');
    expect(out.sort_applied).toBe('start_desc');
  });

  it.each(
    (['any', 'current', 'upcoming', 'past'] as const).map((when) => [
      when,
      EXHIBITION_WHEN_FILTERS[when],
    ]),
  )('maps when=%s to Elasticsearch date math, never a server timestamp', async (when, filters) => {
    const fetchFake = emptyResults();
    const out = structuredOf<ExhibitionsRun>(await search({ when }));
    expect(filtersOf(fetchFake)).toEqual(filters);
    expect(out.when_applied).toBe(when);
    expect(urlOfCall(fetchFake)).not.toMatch(/20\d\d-\d\d-\d\d/);
  });

  it('maps a date window to an overlap of the run, not containment', async () => {
    const fetchFake = emptyResults();
    await search({ date_from: '2024-03-01', date_to: '2024-09-30' });
    expect(filtersOf(fetchFake)).toEqual([
      exhibitionFromClause('2024-03-01'),
      exhibitionToClause('2024-09-30'),
    ]);
  });

  it.each([
    ['date_from', { date_from: '2024-03-01' }, exhibitionFromClause('2024-03-01')],
    ['date_to', { date_to: '2024-09-30' }, exhibitionToClause('2024-09-30')],
  ])('accepts %s alone', async (_name, input, filter) => {
    const fetchFake = emptyResults();
    expect((await search(input)).isError).toBeUndefined();
    expect(filtersOf(fetchFake)).toEqual([filter]);
  });

  it('combines when with a date window', async () => {
    const fetchFake = emptyResults();
    await search({ when: 'past', date_from: '2000-01-01' });
    expect(filtersOf(fetchFake)).toEqual([
      ...EXHIBITION_WHEN_FILTERS.past,
      exhibitionFromClause('2000-01-01'),
    ]);
  });

  it('passes page and limit upstream', async () => {
    const fetchFake = serve(searchEnvelope(rows(3, 21), 100));
    await search({ page: 3, limit: 20 });
    expect(bodyOf(fetchFake)).toMatchObject({ page: 3, limit: 20 });
  });

  it('builds the same request from blank optional inputs as from none', async () => {
    const fetchFake = emptyResults();
    await search();
    const blank = Object.fromEntries(
      ['query', 'when', 'date_from', 'date_to', 'sort', 'artwork_id', 'artist_id'].map(
        (name, index) => [name, index % 2 === 0 ? '' : '   '],
      ),
    );
    const blankFetch = emptyResults();
    const result = await search(blank);
    expect(result.isError).toBeUndefined();
    expect(bodyOf(blankFetch)).toEqual(bodyOf(fetchFake));
    expect(structuredOf<ExhibitionsRun>(result)).toMatchObject({
      when_applied: 'any',
      sort_applied: 'start_desc',
    });
  });

  it('reads numbers sent as strings as the values they spell', async () => {
    const page = searchEnvelope(rows(5, 6), 40);
    const spelledFetch = serve(page);
    const spelled = await search({
      query: '1942',
      artwork_id: '16568',
      artist_id: ' 35809 ',
      page: '2',
      limit: '5',
    });
    expect(bodyOf(spelledFetch)).toMatchObject({ page: 2, limit: 5 });
    expect(mustOf(spelledFetch)).toEqual([
      { simple_query_string: { query: '1942', default_operator: 'and' } },
    ]);
    expect(filtersOf(spelledFetch)).toEqual([
      { term: { artwork_ids: 16568 } },
      { term: { artist_ids: 35809 } },
    ]);
    serve(page);
    const typed = await search({
      query: '1942',
      artwork_id: 16568,
      artist_id: 35809,
      page: 2,
      limit: 5,
    });
    expect(structuredOf<ExhibitionsRun>(spelled)).toEqual(structuredOf<ExhibitionsRun>(typed));
    expect(structuredOf<ExhibitionsRun>(spelled)).toMatchObject({ page: 2, cap: 5, shown: 5 });
    expect(spelled.content).toEqual(typed.content);
  });

  it('reads a blank query beside a sort as no query', async () => {
    const fetchFake = emptyResults();
    const out = structuredOf<ExhibitionsRun>(await search({ query: '  ', sort: 'start_asc' }));
    expect(mustOf(fetchFake)).toEqual([]);
    expect(out.sort_applied).toBe('start_asc');
  });

  it.each([
    ['page', { page: '' }],
    ['limit', { limit: '   ' }],
  ])('reads a blank %s as unset, taking its default', async (_name, extra) => {
    const fetchFake = emptyResults();
    const result = await search(extra);
    expect(result.isError).toBeUndefined();
    expect(bodyOf(fetchFake)).toMatchObject({ page: 1, limit: 10 });
  });
});

// --- Input validation ----------------------------------------------------------------------------

describe('artic_search_exhibitions input validation', () => {
  it.each([
    ['a query over 200 characters', { query: 'x'.repeat(201) }, 'query'],
    ['an unknown when', { when: 'soon' }, 'when'],
    ['a malformed title flag', { include_artwork_titles: 'sometimes' }, 'include_artwork_titles'],
    ['an unknown sort', { sort: 'popularity' }, 'sort'],
    ['a slash-separated date_from', { date_from: '2024/03/01' }, 'date_from'],
    ['a compact date_from', { date_from: '20240301' }, 'date_from'],
    ['a date-time date_from', { date_from: '2024-03-01T00:00:00Z' }, 'date_from'],
    ['an impossible month in date_to', { date_to: '2024-13-01' }, 'date_to'],
    ['an impossible day in date_to', { date_to: '2024-02-31' }, 'date_to'],
    ['a text date_to', { date_to: 'tomorrow' }, 'date_to'],
    ['page 0', { page: 0 }, 'page'],
    ['page 1001', { page: 1001 }, 'page'],
    ['limit 0', { limit: 0 }, 'limit'],
    ['a noncanonical limit', { limit: '01001' }, 'limit'],
    ['a fractional page', { page: 1.5 }, 'page'],
  ])('rejects %s without calling upstream', async (_name, input, field) => {
    const fetchFake = emptyResults();
    const error = errorOf(await search(input));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data.reason).toBe('invalid_arguments');
    expect(JSON.stringify(error.data.issues)).toContain(`"${field}"`);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it.each([
    ['page 40 at limit 25', { page: 40, limit: 25 }],
    ['limit 25', { limit: 25 }],
    ['page 10 at limit 100', { page: 10, limit: 100 }],
    ['a leap day', { date_from: '2024-02-29' }],
    ['a query of exactly 200 characters', { query: 'x'.repeat(200) }],
  ])('accepts %s', async (_name, input) => {
    emptyResults();
    expect((await search(input)).isError).toBeUndefined();
  });

  it('describes how a missing opening or closing date is read, on the filters and the row', () => {
    expect(z.toJSONSchema(searchExhibitions.input, { io: 'input' })).toMatchObject({
      properties: {
        when: {
          description: expect.stringMatching(
            /no recorded closing date is past when marked Closed, else current from its opening/,
          ),
        },
        date_from: {
          description: expect.stringMatching(
            /no recorded closing date ran on its opening date alone when marked Closed, else runs on from its opening; one with only a closing date ran on that date alone; one with no dates matches no window/,
          ),
        },
        date_to: { description: expect.stringContaining('Missing dates are read as described') },
      },
    });
    expect(z.toJSONSchema(searchExhibitions.output)).toMatchObject({
      properties: {
        exhibitions: {
          items: {
            properties: {
              start: {
                description: expect.stringMatching(
                  /absent when not recorded\. A show without one is never current or upcoming/,
                ),
              },
              end: {
                description: expect.stringMatching(
                  /absent when not recorded\. A show without one counts as closed after its opening date when marked Closed, else as still running/,
                ),
              },
            },
          },
        },
      },
    });
  });
});

// --- Query text ----------------------------------------------------------------------------------

describe('artic_search_exhibitions query text', () => {
  const MATCH_ALL = 'query * matched every exhibition; only the other filters applied.';

  it('sends query * as no text condition, newest first, and says so on both surfaces', async () => {
    const withoutQuery = serve(searchEnvelope(rows(10), 40));
    await search({ artist_id: 35809 });
    const fetchFake = serve(searchEnvelope(rows(10), 40));
    const result = await search({ query: '*', artist_id: 35809 });
    const out = structuredOf<ExhibitionsRun>(result);
    expect(fetchFake.mock.calls[0]?.[0]).toEqual(withoutQuery.mock.calls[0]?.[0]);
    expect(JSON.stringify(fetchFake.mock.calls[0])).not.toContain('simple_query_string');
    expect(filtersOf(fetchFake)).toEqual([{ term: { artist_ids: 35809 } }]);
    expect(out).toMatchObject({
      totalCount: 40,
      shown: 10,
      next_page: 2,
      sort_applied: 'start_desc',
    });
    expect(out.notice).toBe(`${MATCH_ALL} More matches: call again with page 2.`);
    const rendered = result.content.map((block) => (block.type === 'text' ? block.text : ''));
    expect(markdownText(rendered.join('\n\n'))).toContain(MATCH_ALL);
  });

  it('gives no query advice when query * matches nothing under the filters', async () => {
    emptyResults();
    const out = structuredOf<ExhibitionsRun>(await search({ query: '*', when: 'upcoming' }));
    expect(out.notice).toBe(
      `${MATCH_ALL} No exhibitions matched. Set when to "any" to include all dates.`,
    );
  });

  it('leaves lone punctuation out of a query with a term, without the notice', async () => {
    const fetchFake = emptyResults();
    const out = structuredOf<ExhibitionsRun>(await search({ query: 'Arts & Crafts' }));
    expect(mustOf(fetchFake)).toEqual([
      { simple_query_string: { query: 'Arts Crafts', default_operator: 'and' } },
    ]);
    expect(out.notice).toBe('No exhibitions matched. All words must match; try fewer words.');
  });

  it('refuses a query with no term before any upstream call, on both surfaces', async () => {
    const fetchFake = emptyResults();
    const result = await search({ query: '-*', when: 'past' });
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('query_without_terms');
    expect(error.message).toBe(
      'query holds no word or number to search for; try words such as "impressionism".',
    );
    expect(error.data.recovery?.hint).toBe(
      'Put a word or number in query, or omit query to list exhibitions by when, date_from, date_to, artwork_id, or artist_id alone.',
    );
    expect(markdownText(textOf(result))).toContain(
      'query holds no word or number to search for; try words such as "impressionism".\nRecovery: Put a word or number in query, or omit query',
    );
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('declares query_without_terms as a caller-input notice', () => {
    expect(
      searchExhibitions.errors?.find((entry) => entry.reason === 'query_without_terms'),
    ).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      retryable: false,
      severity: 'notice',
    });
  });
});

// --- Date-range guard -----------------------------------------------------------------------------

describe('artic_search_exhibitions date-range guard', () => {
  it('trims both calendar dates before comparing or sending them', async () => {
    const fetch = emptyResults();
    const bad = await search({ date_from: ' 2027-02-03 ', date_to: ' 2027-01-03 ' });
    expect(errorOf(bad).data.reason).toBe('invalid_date_range');
    expect(fetch).not.toHaveBeenCalled();
    const good = await search({ date_from: ' 2027-01-03 ', date_to: ' 2027-02-03 ' });
    expect(good.isError).toBeUndefined();
    const body = JSON.stringify(bodyOf(fetch));
    expect(body).toContain('2027-01-03');
    expect(body).toContain('2027-02-03');
    expect(body).not.toContain(' 2027-');
  });

  it('fails invalid_date_range when date_from is later than date_to', async () => {
    const fetchFake = emptyResults();
    const result = await search({ date_from: '2024-10-01', date_to: '2024-09-30' });
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('invalid_date_range');
    expect(error.data.recovery?.hint).toBe(
      'Set date_from on or before date_to, both as YYYY-MM-DD, and call artic_search_exhibitions again.',
    );
    expect(textOf(result)).toContain('Recovery: Set date_from on or before date_to');
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('accepts equal dates, a one-day window', async () => {
    const fetchFake = emptyResults();
    const result = await search({ date_from: '2024-05-05', date_to: '2024-05-05' });
    expect(result.isError).toBeUndefined();
    expect(filtersOf(fetchFake)).toEqual([
      exhibitionFromClause('2024-05-05'),
      exhibitionToClause('2024-05-05'),
    ]);
  });

  it('compares dates across a year boundary', async () => {
    emptyResults();
    expect(
      errorOf(await search({ date_from: '2025-01-01', date_to: '2024-12-31' })).data.reason,
    ).toBe('invalid_date_range');
  });

  it('does not reject a reversed window when one date is blank', async () => {
    emptyResults();
    const result = await search({ date_from: '2025-01-01', date_to: '' });
    expect(result.isError).toBeUndefined();
  });

  it.each([
    ['Invalid limit', API_INVALID_LIMIT_BODY],
    ['Invalid number of results', API_INVALID_RESULTS_BODY],
  ])('maps an upstream "%s" refusal to page_beyond_window', async (_name, body) => {
    installAicService(scriptedFetch(jsonResponder(body, 403)));
    const result = await search({ query: 'prints' });
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('page_beyond_window');
    expect(error.data.recovery?.hint).toBe(
      'Only the first 1,000 matches are reachable. Narrow artic_search_exhibitions with artwork_id, artist_id, query text, when, or date_from and date_to, and start again at page 1.',
    );
  });
});

// --- Pagination and enrichment -----------------------------------------------------------------------------

describe('artic_search_exhibitions paging and enrichment', () => {
  it.each([
    [40, 25, 5000, 25, WINDOW_NOTICE],
    [4, 10, 25, 0, 'Page 4 is past the last match (25 total); request a lower page.'],
  ])(
    'retains relationship filters at page %i and limit %i',
    async (page, limit, total, shown, notice) => {
      const fetchFake = serve(searchEnvelope(rows(shown), total));
      const result = await search({ page, limit, artwork_id: 16568, artist_id: 35809 });
      const out = structuredOf<ExhibitionsRun>(result);
      expect(out).toMatchObject({ shown, notice, totalCount: total });
      expect(out).not.toHaveProperty('next_page');
      expect(filtersOf(fetchFake)).toEqual([
        { term: { artwork_ids: 16568 } },
        { term: { artist_ids: 35809 } },
      ]);
      expect(
        result.content.some((block) => block.type === 'text' && block.text.includes(notice)),
      ).toBe(true);
    },
  );
  it('returns the zero-result page with every required enrichment field', async () => {
    emptyResults();
    const out = structuredOf<ExhibitionsRun>(await search());
    expect(out).toEqual({
      exhibitions: [],
      when_applied: 'any',
      sort_applied: 'start_desc',
      page: 1,
      has_more: false,
      license_text: ARTWORK_LICENSE,
      totalCount: 0,
      truncated: false,
      shown: 0,
      cap: 10,
      notice: 'No exhibitions matched.',
    });
  });

  it('adds every zero-hit fragment that applies, in order', async () => {
    emptyResults();
    const out = structuredOf<ExhibitionsRun>(
      await search({ query: 'nothing', when: 'upcoming', date_from: '2030-01-01' }),
    );
    expect(out.notice).toBe(
      'No exhibitions matched. Set when to "any" to include all dates. Widen date_from/date_to. All words must match; try fewer words.',
    );
  });

  it.each([
    [
      'when alone',
      { when: 'current' },
      'No exhibitions matched. Set when to "any" to include all dates.',
    ],
    [
      'a date_to alone',
      { date_to: '1900-01-01' },
      'No exhibitions matched. Widen date_from/date_to.',
    ],
    [
      'a query alone',
      { query: 'zzz' },
      'No exhibitions matched. All words must match; try fewer words.',
    ],
  ])('gives the zero-hit fragment for %s', async (_name, input, notice) => {
    emptyResults();
    expect(structuredOf<ExhibitionsRun>(await search(input)).notice).toBe(notice);
  });

  it('returns the under-cap page with the total, no next page, and no notice', async () => {
    serve(searchEnvelope(rows(3), 3));
    const out = structuredOf<ExhibitionsRun>(await search());
    expect(out).toMatchObject({
      page: 1,
      has_more: false,
      totalCount: 3,
      truncated: false,
      shown: 3,
      cap: 10,
    });
    expect(out.exhibitions.map((exhibition) => exhibition.id)).toEqual([1, 2, 3]);
    expect(out).not.toHaveProperty('next_page');
    expect(out).not.toHaveProperty('notice');
  });

  it('points at the next page when matches remain inside the window', async () => {
    serve(searchEnvelope(rows(10), 25));
    const out = structuredOf<ExhibitionsRun>(await search());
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
    const out = structuredOf<ExhibitionsRun>(await search({ page: 3 }));
    expect(out).toMatchObject({ page: 3, has_more: false, truncated: false, shown: 5 });
    expect(out).not.toHaveProperty('next_page');
    expect(out).not.toHaveProperty('notice');
  });

  it('has no more when the page ends exactly on the total', async () => {
    serve(searchEnvelope(rows(10, 11), 20));
    const out = structuredOf<ExhibitionsRun>(await search({ page: 2 }));
    expect(out.has_more).toBe(false);
    expect(out).not.toHaveProperty('next_page');
  });

  it('explains a page past the last match', async () => {
    serve(searchEnvelope([], 25));
    const out = structuredOf<ExhibitionsRun>(await search({ page: 4 }));
    expect(out).toMatchObject({ has_more: false, truncated: false, shown: 0, totalCount: 25 });
    expect(out.notice).toBe('Page 4 is past the last match (25 total); request a lower page.');
  });

  it('offers page 40 at limit 25 because it still ends inside the window', async () => {
    serve(searchEnvelope(rows(25, 951), 5000));
    const out = structuredOf<ExhibitionsRun>(await search({ page: 39, limit: 25 }));
    expect(out).toMatchObject({ has_more: true, next_page: 40 });
  });

  it('withholds next_page and names the window on the last reachable page', async () => {
    serve(searchEnvelope(rows(25, 976), 5000));
    const out = structuredOf<ExhibitionsRun>(await search({ page: 40, limit: 25 }));
    expect(out).toMatchObject({
      has_more: true,
      truncated: true,
      shown: 25,
      notice: WINDOW_NOTICE,
    });
    expect(out).not.toHaveProperty('next_page');
  });

  it.each([
    ['a row that has no integer id', searchEnvelope([exhibitionRecord(1), { title: 'no id' }], 2)],
    ['no total', { data: [exhibitionRecord(1)], info: { license_text: 'x' } }],
  ])('fails a page with %s rather than skipping rows or counting them', async (_shape, body) => {
    serve(body);
    const result = await search();
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(textOf(result)).toContain('not the expected JSON envelope');
  });
});

// --- Records ---------------------------------------------------------------------------------------------------

describe('artic_search_exhibitions records', () => {
  it('requests titles at the page cap and beyond the last match', async () => {
    const fetchFake = installAicService(
      scriptedFetch(
        numberedSearch(100, (id) =>
          exhibitionRecord(id, { artwork_ids: [id], artwork_titles: [`Work ${id}`] }),
        ),
      ),
    );
    const input = { limit: 100, include_artwork_titles: true };
    const full = await search(input);
    const { exhibitions } = structuredOf<ExhibitionsRun>(full);
    expect(exhibitions).toHaveLength(100);
    expect(exhibitions[99]?.artworks).toEqual([{ id: 100, title: 'Work 100' }]);
    expect(textOf(full)).toContain('Work 100 (id 100)');
    const past = await search({ ...input, page: 2 });
    expect(structuredOf<ExhibitionsRun>(past).notice).toContain('past the last match');
    expect(textOf(past)).toContain('No exhibition rows on this page.');
    for (const call of [0, 1]) expect(bodyOf(fetchFake, call).fields).toContain('artwork_titles');
  });

  it('returns ordered ids alone by default even when the museum sends titles', async () => {
    const fetchFake = serve(
      searchEnvelope([
        exhibitionRecord(1, {
          artwork_ids: [23, 7],
          artwork_titles: ['Secret A', 'Secret B'],
          artist_ids: [9],
        }),
      ]),
    );
    const result = await search();
    expect(bodyOf(fetchFake).fields).toBe(FIELDS);
    const [row] = structuredOf<ExhibitionsRun>(result).exhibitions;
    expect(row?.artworks).toEqual([{ id: 23 }, { id: 7 }]);
    expect(row).toMatchObject({
      title: 'Synthetic Exhibition 1',
      artist_ids: [9],
      artwork_count: 2,
    });
    expect(textOf(result)).toContain('**Artworks listed:** 2\n  - id 23\n  - id 7');
    expect(textOf(result)).not.toContain('Secret');
  });

  it('normalizes a fully populated exhibition', async () => {
    serve(
      searchEnvelope(
        [
          exhibitionRecord(7, {
            status: 'Confirmed',
            gallery_id: 4,
            gallery_title: 'Gallery 100',
            short_description: '<p>A synthetic <em>show</em>.</p><p>Second &amp; last.</p>',
            web_url: 'https://www.artic.edu/exhibitions/7/synthetic',
            image_id: '11111111-2222-3333-4444-555555555555',
            image_url: 'https://images.example.test/ignored.jpg',
            artwork_ids: [101, 102],
            artwork_titles: ['First Work', '<em>Second</em> Work'],
            artist_ids: [900, 901],
            is_featured: true,
          }),
        ],
        1,
      ),
    );
    const [exhibition] = structuredOf<ExhibitionsRun>(
      await search({ include_artwork_titles: true }),
    ).exhibitions;
    expect(exhibition).toMatchObject({
      id: 7,
      title: 'Synthetic Exhibition 7',
      status: 'Confirmed',
      start: '2020-01-01T00:00:00-06:00',
      end: '2020-06-01T00:00:00-05:00',
      gallery: 'Gallery 100',
      web_url: 'https://www.artic.edu/exhibitions/7/synthetic',
      image_url: `${IIIF_URL}/11111111-2222-3333-4444-555555555555/full/843,/0/default.jpg`,
      is_featured: true,
      artwork_count: 2,
      artworks: [
        { id: 101, title: 'First Work' },
        { id: 102, title: 'Second Work' },
      ],
      artist_ids: [900, 901],
    });
    expect(exhibition?.summary).toMatch(/^A synthetic show\.\s+Second & last\.$/);
    expect(exhibition).not.toHaveProperty('gallery_id');
  });

  it('falls back to the museum image URL when no IIIF image id is linked', async () => {
    serve(
      searchEnvelope(
        [exhibitionRecord(1, { image_url: 'https://images.example.test/show.jpg' })],
        1,
      ),
    );
    const [exhibition] = structuredOf<ExhibitionsRun>(await search()).exhibitions;
    expect(exhibition?.image_url).toBe('https://images.example.test/show.jpg');
  });

  it('builds the IIIF image URL on the base the envelope reports', async () => {
    serve(
      searchEnvelope([exhibitionRecord(1, { image_id: IMAGE_ID })], 1, {
        iiifUrl: 'https://www.artic.edu/iiif/3',
      }),
    );
    const [exhibition] = structuredOf<ExhibitionsRun>(await search()).exhibitions;
    expect(exhibition?.image_url).toBe(
      `https://www.artic.edu/iiif/3/${IMAGE_ID}/full/843,/0/default.jpg`,
    );
  });

  it('prints no web or image line for a URL that is not http or https', async () => {
    serve(
      searchEnvelope(
        [
          exhibitionRecord(1, {
            web_url: 'javascript:alert(1)',
            image_url: 'data:image/png;base64,AAAA',
          }),
        ],
        1,
      ),
    );
    const result = await search();
    const [exhibition] = structuredOf<ExhibitionsRun>(result).exhibitions;
    expect(exhibition).not.toHaveProperty('web_url');
    expect(exhibition).not.toHaveProperty('image_url');
    expect(textOf(result)).not.toContain('javascript:');
    expect(textOf(result)).not.toContain('data:image');
  });

  it('pairs artwork ids with titles by index when the lists are the same length', async () => {
    serve(
      searchEnvelope(
        [exhibitionRecord(1, { artwork_ids: [5, 6, 7], artwork_titles: ['A', 'B', 'C'] })],
        1,
      ),
    );
    const [exhibition] = structuredOf<ExhibitionsRun>(
      await search({ include_artwork_titles: 'true' }),
    ).exhibitions;
    expect(exhibition?.artworks).toEqual([
      { id: 5, title: 'A' },
      { id: 6, title: 'B' },
      { id: 7, title: 'C' },
    ]);
  });

  it.each([
    ['more ids than titles', [5, 6, 7], ['A', 'B']],
    ['more titles than ids', [5, 6], ['A', 'B', 'C']],
    ['no titles', [5, 6], []],
  ])(
    'gives each artwork its id alone, never a guessed title, with %s',
    async (_name, ids, titles) => {
      serve(searchEnvelope([exhibitionRecord(1, { artwork_ids: ids, artwork_titles: titles })], 1));
      const result = await search({ include_artwork_titles: true });
      const [exhibition] = structuredOf<ExhibitionsRun>(result).exhibitions;
      expect(exhibition?.artworks).toEqual(ids.map((id) => ({ id })));
      expect(exhibition?.artwork_count).toBe(ids.length);
      const text = textOf(result);
      for (const id of ids) expect(text).toContain(`  - id ${id}`);
    },
  );

  it('keeps an artwork id with a blank title as an id alone', async () => {
    serve(
      searchEnvelope([exhibitionRecord(1, { artwork_ids: [5, 6], artwork_titles: ['', 'B'] })], 1),
    );
    const [exhibition] = structuredOf<ExhibitionsRun>(
      await search({ include_artwork_titles: true }),
    ).exhibitions;
    expect(exhibition?.artworks).toEqual([{ id: 5 }, { id: 6, title: 'B' }]);
  });

  it('ignores non-integer artwork and artist ids', async () => {
    serve(
      searchEnvelope(
        [
          exhibitionRecord(1, {
            artwork_ids: [5, 'x', null, 6.5, 7],
            artwork_titles: ['A', 'B', 'C', 'D', 'E'],
            artist_ids: [9, 'y', null],
          }),
        ],
        1,
      ),
    );
    const result = await search({ include_artwork_titles: true });
    const [exhibition] = structuredOf<ExhibitionsRun>(result).exhibitions;
    expect(exhibition?.artwork_count).toBe(2);
    expect(exhibition?.artworks).toEqual([
      { id: 5, title: 'A' },
      { id: 7, title: 'E' },
    ]);
    expect(textOf(result)).toContain('  - A (id 5)\n  - E (id 7)');
    expect(exhibition?.artist_ids).toEqual([9]);
  });

  it('survives a record that carries nothing but an id', async () => {
    serve(searchEnvelope([{ id: 5 }], 1));
    const result = await search();
    const [exhibition] = structuredOf<ExhibitionsRun>(result).exhibitions;
    expect(exhibition).toEqual({
      id: 5,
      title: '',
      artwork_count: 0,
      artworks: [],
      artist_ids: [],
    });
    const text = textOf(result);
    expect(text).toContain('## (untitled) (id 5)');
    expect(text).toContain('- **Artworks listed:** 0');
    expect(text).not.toContain('undefined');
    expect(text).not.toContain('null');
  });

  it('omits null and empty-string fields instead of reporting them', async () => {
    serve(
      searchEnvelope(
        [
          exhibitionRecord(1, {
            status: '',
            gallery_title: '',
            short_description: '',
            web_url: '',
            image_url: '',
            is_featured: null,
          }),
        ],
        1,
      ),
    );
    const [exhibition] = structuredOf<ExhibitionsRun>(await search()).exhibitions;
    for (const key of ['status', 'gallery', 'summary', 'web_url', 'image_url', 'is_featured']) {
      expect(exhibition).not.toHaveProperty(key);
    }
  });

  it('keeps is_featured false, which is a recorded value', async () => {
    serve(searchEnvelope([exhibitionRecord(1, { is_featured: false })], 1));
    const [exhibition] = structuredOf<ExhibitionsRun>(await search()).exhibitions;
    expect(exhibition?.is_featured).toBe(false);
  });
});

// --- Upstream failures -----------------------------------------------------------------------------------------

describe('artic_search_exhibitions upstream failures', () => {
  it.each(UPSTREAM_FAILURES)(
    'maps $name',
    async ({ responder, options, code, reason, forbidden }) => {
      installAicService(scriptedFetch(responder), options);
      const result = await search({ query: 'prints' });
      const error = errorOf(result);
      expect(error.code).toBe(code);
      if (reason) {
        const hint = searchExhibitions.errors?.find((entry) => entry.reason === reason)?.recovery;
        expect(hint).toBeTruthy();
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
      searchExhibitions,
      { query: 'prints' },
      { context: { signal: controller.signal } },
    );
    await vi.waitFor(() => expect(fetchFake).toHaveBeenCalledTimes(1));
    controller.abort(new DOMException('cancelled by caller', 'AbortError'));
    expect(errorOf(await pending).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('declares the six contract reasons with their codes', () => {
    expect(searchExhibitions.errors?.map((entry) => [entry.reason, entry.code])).toEqual([
      ['query_without_terms', JsonRpcErrorCode.ValidationError],
      ['invalid_date_range', JsonRpcErrorCode.ValidationError],
      ['page_beyond_window', JsonRpcErrorCode.ValidationError],
      ['rate_limited', JsonRpcErrorCode.RateLimited],
      ['request_blocked', JsonRpcErrorCode.Forbidden],
      ['upstream_rejected_query', JsonRpcErrorCode.InternalError],
    ]);
  });
});

// --- format() ----------------------------------------------------------------------------------------------------

describe('artic_search_exhibitions format', () => {
  it('carries the same data as structuredContent', async () => {
    serve(
      searchEnvelope(
        [
          exhibitionRecord(7, {
            status: 'Confirmed',
            gallery_title: 'Gallery 100',
            short_description: '<p>A synthetic show.</p>',
            web_url: 'https://www.artic.edu/exhibitions/7/synthetic',
            image_url: 'https://images.example.test/show.jpg',
            artwork_ids: [101, 102],
            artwork_titles: ['First Work', 'Second Work'],
            artist_ids: [900, 901],
            is_featured: true,
          }),
          exhibitionRecord(8),
        ],
        25,
      ),
    );
    const result = await search({ query: 'synthetic', include_artwork_titles: true });
    const out = structuredOf<ExhibitionsRun>(result);
    const text = textOf(result);

    expect(text).toContain('# Exhibitions (2 on this page)');
    expect(text).toContain(`**Page:** ${out.page}`);
    expect(text).toContain(`**When applied:** ${out.when_applied}`);
    expect(text).toContain(`**Sort applied:** ${out.sort_applied}`);
    expect(text).toContain('**More matches:** yes');
    expect(text).toContain(`**Next page:** ${out.next_page}`);
    for (const exhibition of out.exhibitions) {
      expect(text).toContain(`## ${exhibition.title} (id ${exhibition.id})`);
      expect(text).toContain(String(exhibition.start));
      expect(text).toContain(String(exhibition.end));
    }
    expect(text).toContain('**Status:** Confirmed · **Gallery:** Gallery 100 · **Featured:** yes');
    expect(markdownText(text)).toContain('Web: https://www.artic.edu/exhibitions/7/synthetic');
    expect(markdownHtml(text)).toContain('<img src="https://images.example.test/show.jpg"');
    expect(text).toContain('- **Artist ids:** 900, 901');
    expect(text).toContain('- **Artworks listed:** 2');
    expect(text).toContain('  - First Work (id 101)');
    expect(text).toContain('  - Second Work (id 102)');
    expect(text).toContain('### Summary\n> A synthetic show.');
    expect(text).toContain('## License');
    expect(markdownText(text)).toContain(out.license_text);
  });

  it('equals the format() of the structured output', async () => {
    serve(searchEnvelope(rows(2), 2));
    const result = await search();
    const { totalCount, truncated, shown, cap, notice, ...output } =
      structuredOf<ExhibitionsRun>(result);
    void [totalCount, truncated, shown, cap, notice];
    expect(searchExhibitions.format?.(output as never)).toEqual([
      { type: 'text', text: textOf(result) },
    ]);
  });

  it('says there are no rows on an empty page', async () => {
    emptyResults();
    expect(textOf(await search())).toContain('No exhibition rows on this page.');
  });

  it.each([
    [
      'an opening date alone',
      { aic_end_at: null },
      ['end'],
      '- **Dates:** opens 2020-01-01T00:00:00-06:00 · closing date not recorded',
    ],
    [
      'a closing date alone',
      { aic_start_at: null },
      ['start'],
      '- **Dates:** opening date not recorded · closes 2020-06-01T00:00:00-05:00',
    ],
    [
      'no dates',
      { aic_start_at: null, aic_end_at: null },
      ['start', 'end'],
      '- **Dates:** not recorded',
    ],
  ])(
    'names the unrecorded date for %s, absent from structuredContent',
    async (_name, dates, absent, line) => {
      serve(searchEnvelope([exhibitionRecord(1, dates)], 1));
      const result = await search();
      const [exhibition] = structuredOf<ExhibitionsRun>(result).exhibitions;
      for (const key of absent) expect(exhibition).not.toHaveProperty(key);
      expect(textOf(result).split('\n')).toContain(line);
    },
  );

  it('percent-encodes brackets in printed URLs and leaves structuredContent untouched', async () => {
    serve(
      searchEnvelope(
        [
          exhibitionRecord(1, {
            web_url: 'https://www.artic.edu/exhibitions/a[1]',
            image_url: 'https://images.example.test/b[2].jpg',
          }),
        ],
        1,
      ),
    );
    const result = await search();
    const text = textOf(result);
    expect(text).toContain('https://www.artic.edu/exhibitions/a%5B1%5D');
    expect(markdownHtml(text)).toContain('<img src="https://images.example.test/b%5B2%5D.jpg"');
    expect(text).not.toContain('a[1]');
    const [exhibition] = structuredOf<ExhibitionsRun>(result).exhibitions;
    expect(exhibition?.web_url).toBe('https://www.artic.edu/exhibitions/a[1]');
  });

  it('keeps hostile upstream text out of inline markdown slots and structuredContent verbatim', async () => {
    serve(
      searchEnvelope(
        [
          exhibitionRecord(1, {
            title: 'Show&#13;&#10;# Injected title &lt;x&gt; [y]',
            status: HOSTILE_INLINE,
            gallery_title: HOSTILE_INLINE,
            aic_start_at: HOSTILE_INLINE,
            aic_end_at: HOSTILE_INLINE,
            short_description: 'Line one<br># Fake heading<br><br>Line three\u0007',
            artwork_ids: [5],
            artwork_titles: ['Work&#13;&#10;# Injected work [z]'],
          }),
        ],
        1,
        { license: 'License one\r\n# Fake heading\r\n\r\nLicense three' },
      ),
    );
    const result = await search({ include_artwork_titles: true });
    const text = textOf(result);
    const [exhibition] = structuredOf<ExhibitionsRun>(result).exhibitions;

    expect(text).toContain('## Show # Injected title \\<x> \\[y\\] (id 1)');
    expect(text).toContain(
      `- **Dates:** opens ${HOSTILE_INLINE_RENDERED} · closes ${HOSTILE_INLINE_RENDERED}`,
    );
    expect(text).toContain(
      `**Status:** ${HOSTILE_INLINE_RENDERED} · **Gallery:** ${HOSTILE_INLINE_RENDERED}`,
    );
    expect(text).toContain('  - Work # Injected work \\[z\\] (id 5)');
    expect(hasNoUnsafeCharacters(text)).toBe(true);
    expect(text.split('\n').filter((line) => line.startsWith('# '))).toEqual([
      '# Exhibitions (1 on this page)',
    ]);
    const blocks = markdownBlocks(text);
    expect(blocks.filter((block) => block.type === 'heading').map((block) => block.text)).toEqual([
      'Exhibitions (1 on this page)',
      'Show # Injected title <x> [y] (id 1)',
      'Summary',
      'License',
    ]);
    expect(blocks).toContainEqual(
      bulletItem(`Dates: opens ${HOSTILE_INLINE_TEXT} · closes ${HOSTILE_INLINE_TEXT}`),
    );
    expect(blocks).toContainEqual(
      bulletItem(`Status: ${HOSTILE_INLINE_TEXT} · Gallery: ${HOSTILE_INLINE_TEXT}`),
    );
    expect(blocks).toContainEqual(bulletItem('Work # Injected work [z] (id 5)', 2));
    const summary = text.slice(text.indexOf('### Summary')).split('\n').slice(1, 5);
    expect(summary).toEqual(['> Line one', '> \\# Fake heading', '>', '> Line three']);
    const licenseLines = text.slice(text.indexOf('## License')).split('\n').slice(1);
    expect(licenseLines).toEqual(['> License one', '> \\# Fake heading', '>', '> License three']);

    expect(exhibition?.title).toBe('Show\n# Injected title <x> [y]');
    expect(exhibition?.status).toBe(HOSTILE_INLINE);
    expect(exhibition?.gallery).toBe(HOSTILE_INLINE);
    expect(exhibition?.artworks).toEqual([{ id: 5, title: 'Work\n# Injected work [z]' }]);
    expect(structuredOf<ExhibitionsRun>(result).license_text).toBe(
      'License one\r\n# Fake heading\r\n\r\nLicense three',
    );
  });

  it('prints exhibition documents with title, safe link, and id, and equals format(output)', async () => {
    const u1 = 'bf4c4b13-bdf8-14b7-499d-5a7edbbb4dc0';
    const u2 = '3822e9ce-af6c-fe00-086d-5dac01c39aad';
    installAicService(
      routedFetch({
        '/api/v1/exhibitions/search': jsonResponder(
          searchEnvelope(
            [
              exhibitionRecord(6362, {
                title: "Georgia O'Keeffe Retrospective",
                short_description: '<p>Catalog available.</p>',
                document_ids: [u1, u2],
              }),
            ],
            1,
          ),
        ),
        [TEXTS]: jsonResponder(
          searchEnvelope([
            textRecord(u1, {
              title: 'AIC1970OKeeffe_comb.pdf',
              content: `https://www.artic.edu/assets/${u1}?v=a[1]`,
            }),
            textRecord(u2, {
              title: '',
              content: `https://www.artic.edu/assets/${u2}`,
            }),
          ]),
        ),
      }),
    );
    const result = await search();
    const out = structuredOf<ExhibitionsRun>(result);
    const text = textOf(result);
    expect(text).toContain('### Documents');
    expect(markdownText(text)).toContain(
      `AIC1970OKeeffe_comb.pdf · https://www.artic.edu/assets/${u1}?v=a%5B1%5D · id ${u1}`,
    );
    expect(markdownText(text)).toContain(
      `(untitled) · https://www.artic.edu/assets/${u2} · id ${u2}`,
    );
    expect(text).not.toContain('a[1]');
    const docs = fieldOf<{ id: string; title: string; url: string }[]>(
      out.exhibitions[0],
      'documents',
    );
    expect(docs).toEqual([
      {
        id: u1,
        title: 'AIC1970OKeeffe_comb.pdf',
        url: `https://www.artic.edu/assets/${u1}?v=a[1]`,
      },
      { id: u2, title: '', url: `https://www.artic.edu/assets/${u2}` },
    ]);
    const { totalCount, truncated, shown, cap, notice, ...output } = out;
    void [totalCount, truncated, shown, cap, notice];
    expect(searchExhibitions.format?.(output as never)).toEqual([{ type: 'text', text }]);
  });

  it('keeps hostile document titles, URLs, and ids inside their list item', async () => {
    const id = 'uuid\r\n# Injected id';
    installAicService(
      routedFetch({
        '/api/v1/exhibitions/search': jsonResponder(
          searchEnvelope([exhibitionRecord(1, { document_ids: [id] })], 1),
        ),
        [TEXTS]: jsonResponder(
          searchEnvelope([
            textRecord(id, {
              title: 'Catalog&#13;&#10;# Injected [x] &lt;tag&gt;\u0007\u202e',
              content: 'https://www.artic.edu/assets/x\n# Injected url',
            }),
          ]),
        ),
      }),
    );
    const result = await search();
    const text = textOf(result);
    expect(hasNoUnsafeCharacters(text)).toBe(true);
    expect(text.split('\n').filter((line) => line.startsWith('# Injected'))).toEqual([]);
    const blocks = markdownBlocks(text);
    expect(blocks.filter((block) => block.type === 'heading').map((block) => block.text)).toEqual([
      'Exhibitions (1 on this page)',
      'Synthetic Exhibition 1 (id 1)',
      'Documents',
      'License',
    ]);
    expect(blocks).toContainEqual(
      bulletItem(
        'Catalog # Injected [x] <tag> · https://www.artic.edu/assets/x%0A#%20Injected%20url · id uuid\n# Injected id',
      ),
    );
    const [doc] = fieldOf<{ id: string; title: string; url: string }[]>(
      structuredOf<ExhibitionsRun>(result).exhibitions[0],
      'documents',
    );
    expect(doc).toEqual({
      id,
      title: 'Catalog\n# Injected [x] <tag>\u0007\u202e',
      url: 'https://www.artic.edu/assets/x\n# Injected url',
    });
  });
});

// --- Scanned exhibition catalogues (documents) --------------------------------------------------

describe('artic_search_exhibitions documents', () => {
  const EXHIBITIONS = '/api/v1/exhibitions/search';
  const DEGRADED_NOTICE =
    'The scanned exhibition catalogues could not be loaded; the exhibition records themselves are complete. Call artic_search_exhibitions again to retry.';

  const paths = (fetchFake: FetchFake) =>
    fetchFake.mock.calls.map(([url]) => new URL(url).pathname.replace('/api/v1', ''));

  const textIds = (count: number, from = 1) =>
    Array.from({ length: count }, (_, index) => textUuid(from + index));

  const requestedTextIds = (url: string, init: RequestInit): string[] => {
    const body = (typeof init.body === 'string' ? JSON.parse(init.body) : searchBodyOf(url)) as {
      query: { bool: { filter: [{ terms: { id: string[] } }] } };
    };
    return body.query.bool.filter[0].terms.id;
  };

  /** Serves `/exhibitions/search` and `/texts/search` (or a custom responder / reversed records). */
  function serveWithTexts(
    exhibitions: unknown[],
    texts: Responder | Record<string, unknown>[] | undefined,
    total = exhibitions.length,
    options?: Parameters<typeof installAicService>[1],
  ): FetchFake {
    const routes: Record<string, Responder> = {
      [EXHIBITIONS]: jsonResponder(searchEnvelope(exhibitions, total)),
    };
    if (texts !== undefined) {
      routes[TEXTS] = Array.isArray(texts)
        ? (url, init) => {
            const wanted = new Set(requestedTextIds(url, init));
            const matched = texts.filter((row) => wanted.has(String(row.id))).reverse();
            return jsonResponder(searchEnvelope(matched))(url, init);
          }
        : texts;
    }
    return installAicService(routedFetch(routes), options);
  }

  it('describes documents, file-name titles, non-CC0 file rights, and degradation on the schema', () => {
    expect(searchExhibitions.description).toMatch(/documents/);
    expect(searchExhibitions.description).toMatch(/file names/i);
    expect(searchExhibitions.description).toMatch(/beyond CC0/i);
    expect(z.toJSONSchema(searchExhibitions.output)).toMatchObject({
      properties: {
        exhibitions: {
          items: {
            properties: {
              documents: {
                description: expect.stringMatching(/file names.*beyond CC0/i),
                items: {
                  properties: {
                    id: { description: expect.any(String) },
                    title: { description: expect.stringMatching(/file name/i) },
                    url: { description: expect.any(String) },
                  },
                },
              },
            },
          },
        },
      },
    });
    expect(searchExhibitions.enrichment?.notice?.description).toMatch(/scanned catalogues/i);
  });

  it('makes zero /texts/search calls when no exhibition on the page carries document_ids', async () => {
    const fetchFake = serveWithTexts(
      [
        exhibitionRecord(8965, { document_ids: [] }),
        exhibitionRecord(8966, { document_ids: null }),
        exhibitionRecord(8967, { document_ids: ['', '   ', null, 42] }),
        { id: 8968, title: 'Sparse show' },
      ],
      undefined,
    );
    const out = structuredOf<ExhibitionsRun>(await search());
    expect(paths(fetchFake)).toEqual(['/exhibitions/search']);
    for (const row of out.exhibitions) {
      expect(row).not.toHaveProperty('documents');
      expect(row).not.toHaveProperty('document_ids');
    }
    expect(out).not.toHaveProperty('notice');
  });

  it('makes zero /texts/search calls on an empty or past-the-end page', async () => {
    const fetchFake = serveWithTexts([], undefined, 25);
    const out = structuredOf<ExhibitionsRun>(await search({ page: 4 }));
    expect(paths(fetchFake)).toEqual(['/exhibitions/search']);
    expect(out.exhibitions).toEqual([]);
  });

  it('loads realistic exhibition catalogues, deduplicates ids, preserves exhibition order, and drops type', async () => {
    const okeeffeId = 'bf4c4b13-bdf8-14b7-499d-5a7edbbb4dc0';
    const armory1 = '3822e9ce-af6c-fe00-086d-5dac01c39aad';
    const armory2 = '05e6d775-d936-46f8-ef09-3e1bde264632';
    const fetchFake = serveWithTexts(
      [
        exhibitionRecord(6362, {
          title: "Georgia O'Keeffe Retrospective",
          short_description: '<p>Catalog available.</p>',
          document_ids: [okeeffeId, '', okeeffeId],
        }),
        exhibitionRecord(4568, {
          title: 'International Exhibition of Modern Art. The Armory Show.',
          document_ids: [armory1, armory2, okeeffeId],
        }),
        exhibitionRecord(8965, {
          title: 'Of Gods and Glamour',
          document_ids: [],
        }),
      ],
      [
        // Upstream returns scrambled order (as observed live for 6362 + 4568).
        textRecord(armory2, { title: 'N5015.A8_F67_1913.pdf' }),
        textRecord(okeeffeId, { title: '<em>AIC1970OKeeffe_comb.pdf</em>' }),
        textRecord(armory1, { title: 'AIC1913IntlModArt_comb.pdf' }),
      ],
    );
    const result = await search();
    const out = structuredOf<ExhibitionsRun>(result);
    expect(paths(fetchFake)).toEqual(['/exhibitions/search', '/texts/search']);
    expect(idSearchesOf(fetchFake, TEXTS)).toEqual([
      { ids: [okeeffeId, armory1, armory2], fields: 'id,title,type,content' },
    ]);
    expect(out.exhibitions[0]?.documents).toEqual([
      {
        id: okeeffeId,
        title: 'AIC1970OKeeffe_comb.pdf',
        url: `https://www.artic.edu/assets/${okeeffeId}`,
      },
    ]);
    expect(out.exhibitions[1]?.documents).toEqual([
      {
        id: armory1,
        title: 'AIC1913IntlModArt_comb.pdf',
        url: `https://www.artic.edu/assets/${armory1}`,
      },
      {
        id: armory2,
        title: 'N5015.A8_F67_1913.pdf',
        url: `https://www.artic.edu/assets/${armory2}`,
      },
      {
        id: okeeffeId,
        title: 'AIC1970OKeeffe_comb.pdf',
        url: `https://www.artic.edu/assets/${okeeffeId}`,
      },
    ]);
    expect(out.exhibitions[2]).not.toHaveProperty('documents');
    for (const row of out.exhibitions) {
      expect(row).not.toHaveProperty('document_ids');
    }
    expect(out).not.toHaveProperty('notice');
  });

  it('drops non-text ids and non-HTTP(S) URLs, omitting documents when none resolve (exhibition 2338 pattern)', async () => {
    const imageOnlyIds = textIds(25, 1);
    const mixedText = textUuid(101);
    const mixedImage = textUuid(102);
    const badUrlText = textUuid(103);
    const ftpUrlText = textUuid(104);
    const onlyBadUrlText = textUuid(105);
    serveWithTexts(
      [
        exhibitionRecord(2338, {
          title: 'Making Place: The Architecture of David Adjaye',
          document_ids: imageOnlyIds,
        }),
        exhibitionRecord(6902, {
          title: 'Chicago and Vicinity 79th Annual: Prints and Multiples',
          document_ids: [mixedImage, badUrlText, mixedText, ftpUrlText],
        }),
        exhibitionRecord(9001, {
          title: 'Only unsafe link',
          document_ids: [onlyBadUrlText],
        }),
      ],
      [
        // None of exhibition 2338's 25 /images ids exist in /texts.
        textRecord(mixedText, { title: 'AIC1981C&V79th_comb.pdf' }),
        textRecord(badUrlText, { content: 'javascript:alert(1)' }),
        textRecord(ftpUrlText, { content: 'ftp://www.artic.edu/assets/old.pdf' }),
        textRecord(onlyBadUrlText, { content: '' }),
      ],
    );
    const result = await search();
    const out = structuredOf<ExhibitionsRun>(result);
    expect(out.exhibitions[0]).not.toHaveProperty('documents');
    expect(out.exhibitions[1]?.documents).toEqual([
      {
        id: mixedText,
        title: 'AIC1981C&V79th_comb.pdf',
        url: `https://www.artic.edu/assets/${mixedText}`,
      },
    ]);
    expect(out.exhibitions[2]).not.toHaveProperty('documents');
    expect(textOf(result)).not.toContain('javascript:');
    expect(textOf(result)).not.toContain('ftp://');
    expect(out).not.toHaveProperty('notice');
  });

  it('chunks >100 unique document_ids into concurrent 100-id POST requests behind the firewall and preserves order across chunk boundaries', async () => {
    const ids = textIds(137, 1);
    const records = ids.map((id) => textRecord(id, { title: `Doc ${id.slice(-4)}` }));
    const hold = barrier(2);
    const textsResponder: Responder = hold(
      behindFirewall((url, init) => {
        const wanted = new Set(requestedTextIds(url, init));
        const matched = records.filter((row) => wanted.has(row.id)).reverse();
        return jsonResponder(searchEnvelope(matched))(url, init);
      }),
    );
    const fetchFake = serveWithTexts(
      [
        exhibitionRecord(1, { document_ids: ids.slice(0, 80) }),
        // Straddles the 100-id chunk boundary (80..119).
        exhibitionRecord(2, { document_ids: ids.slice(80, 120) }),
        exhibitionRecord(3, { document_ids: ids.slice(120, 137) }),
      ],
      textsResponder,
    );
    const out = structuredOf<ExhibitionsRun>(await search());
    const searches = idSearchesOf(fetchFake, TEXTS);
    expect(searches.map((entry) => entry.ids.length)).toEqual([100, 37]);
    expect(searches[0]?.ids).toEqual(ids.slice(0, 100));
    expect(searches[1]?.ids).toEqual(ids.slice(100, 137));
    expect(fieldOf<{ id: string }[]>(out.exhibitions[0], 'documents').map((doc) => doc.id)).toEqual(
      ids.slice(0, 80),
    );
    expect(fieldOf<{ id: string }[]>(out.exhibitions[1], 'documents').map((doc) => doc.id)).toEqual(
      ids.slice(80, 120),
    );
    expect(fieldOf<{ id: string }[]>(out.exhibitions[2], 'documents').map((doc) => doc.id)).toEqual(
      ids.slice(120, 137),
    );
    expect(out).not.toHaveProperty('notice');
  });

  it('does not cap exactly 400 unique document_ids across 4 concurrent chunks', async () => {
    const ids = textIds(400, 1);
    const records = ids.map((id) => textRecord(id));
    const hold = barrier(4);
    const fetchFake = serveWithTexts(
      [
        exhibitionRecord(1, { document_ids: ids.slice(0, 200) }),
        exhibitionRecord(2, { document_ids: ids.slice(200, 400) }),
      ],
      hold((url, init) => {
        const wanted = new Set(requestedTextIds(url, init));
        return jsonResponder(searchEnvelope(records.filter((row) => wanted.has(row.id))))(
          url,
          init,
        );
      }),
    );
    const out = structuredOf<ExhibitionsRun>(await search());
    expect(idSearchesOf(fetchFake, TEXTS).map((entry) => entry.ids.length)).toEqual([
      100, 100, 100, 100,
    ]);
    expect(fieldOf<unknown[]>(out.exhibitions[0], 'documents')).toHaveLength(200);
    expect(fieldOf<unknown[]>(out.exhibitions[1], 'documents')).toHaveLength(200);
    expect(out).not.toHaveProperty('notice');
  });

  it('caps at 400 unique document_ids across exhibitions and discloses affected ids on both surfaces', async () => {
    const ids = textIds(405, 1);
    const records = ids.map((id) => textRecord(id));
    const fetchFake = serveWithTexts(
      [
        exhibitionRecord(10, { document_ids: ids.slice(0, 200) }),
        exhibitionRecord(20, { document_ids: ids.slice(200, 402) }),
        exhibitionRecord(30, { document_ids: ids.slice(402, 405) }),
      ],
      records,
    );
    const result = await search();
    const out = structuredOf<ExhibitionsRun>(result);
    const requested = idSearchesOf(fetchFake, TEXTS).flatMap((entry) => entry.ids);
    expect(requested).toHaveLength(400);
    expect(requested[399]).toBe(textUuid(400));
    expect(fieldOf<unknown[]>(out.exhibitions[0], 'documents')).toHaveLength(200);
    expect(fieldOf<unknown[]>(out.exhibitions[1], 'documents')).toHaveLength(200);
    expect(out.exhibitions[2]).not.toHaveProperty('documents');
    const expectedNotice =
      'Scanned exhibition catalogues are capped at 400 document ids per call; exhibitions 20, 30 are missing some or all of them. Call artic_search_exhibitions with a smaller limit to load them.';
    expect(out.notice).toBe(expectedNotice);
    expect(
      result.content.some((block) => block.type === 'text' && block.text.includes(expectedNotice)),
    ).toBe(true);
  });

  it('uses singular wording when one exhibition on a multi-row page exceeds the 400-id cap', async () => {
    const ids = textIds(401, 1);
    const records = ids.map((id) => textRecord(id));
    serveWithTexts(
      [
        exhibitionRecord(10, { document_ids: ids.slice(0, 200) }),
        exhibitionRecord(20, { document_ids: ids.slice(200, 401) }),
      ],
      records,
    );
    const out = structuredOf<ExhibitionsRun>(await search());
    expect(out.notice).toBe(
      'Scanned exhibition catalogues are capped at 400 document ids per call; exhibition 20 is missing some or all of them. Call artic_search_exhibitions with a smaller limit to load them.',
    );
  });

  it('discloses when a single exhibition alone exceeds the 400-id cap without suggesting a smaller limit', async () => {
    const ids = textIds(401, 1);
    const records = ids.map((id) => textRecord(id));
    serveWithTexts([exhibitionRecord(77, { document_ids: ids })], records);
    const out = structuredOf<ExhibitionsRun>(await search({ limit: 1 }));
    expect(fieldOf<unknown[]>(out.exhibitions[0], 'documents')).toHaveLength(400);
    expect(out.notice).toBe(
      'Scanned exhibition catalogues are capped at 400 document ids per call. Exhibition 77 alone exceeds this cap.',
    );
  });

  it.each([
    ['429 rate limit', jsonResponder({}, 429)],
    ['403 edge block', textResponder(EDGE_BLOCK_HTML, 403, { 'content-type': 'text/html' })],
    ['400 text body', textResponder(ES_BAD_REQUEST_TEXT, 400)],
    ['404 API error body', jsonResponder(API_NOT_FOUND_BODY, 404)],
    ['500 server error', textResponder('boom', 500, { 'content-type': 'text/plain' })],
    ['200 non-JSON body', textResponder('<html>maintenance</html>', 200)],
    ['200 without data envelope', jsonResponder({ unexpected: true })],
    ['network failure', networkErrorResponder()],
  ])(
    'degrades on a %s from /texts/search, keeping complete exhibitions and retry notice on both surfaces',
    async (_name, responder) => {
      serveWithTexts(
        [
          exhibitionRecord(6362, { document_ids: [textUuid(1)] }),
          exhibitionRecord(8965, { document_ids: [] }),
        ],
        responder,
      );
      const result = await search();
      const out = structuredOf<ExhibitionsRun>(result);
      expect(out.exhibitions.map((row) => row.id)).toEqual([6362, 8965]);
      for (const row of out.exhibitions) expect(row).not.toHaveProperty('documents');
      expect(out.notice).toBe(DEGRADED_NOTICE);
      expect(
        result.content.some(
          (block) => block.type === 'text' && block.text.includes(DEGRADED_NOTICE),
        ),
      ).toBe(true);
      expect(JSON.stringify(result)).not.toContain('artic-test-index');
    },
  );

  it('degrades on a /texts/search timeout', async () => {
    serveWithTexts([exhibitionRecord(6362, { document_ids: [textUuid(1)] })], hangingResponder, 1, {
      retry: { baseDelayMs: 0, deadlineMs: 50 },
    });
    const out = structuredOf<ExhibitionsRun>(await search());
    expect(out.exhibitions).toHaveLength(1);
    expect(out.exhibitions[0]).not.toHaveProperty('documents');
    expect(out.notice).toBe(DEGRADED_NOTICE);
  });

  it('degrades all-or-nothing when one of multiple /texts/search chunks fails so straddling shows never truncate silently', async () => {
    const ids = textIds(150, 1);
    let textCalls = 0;
    serveWithTexts(
      [
        exhibitionRecord(1, { document_ids: ids.slice(0, 60) }),
        exhibitionRecord(2, { document_ids: ids.slice(60, 150) }),
      ],
      (url, init) => {
        textCalls += 1;
        const chunk = requestedTextIds(url, init);
        if (chunk.length === 100) {
          return jsonResponder(searchEnvelope(chunk.map((id) => textRecord(id))))(url, init);
        }
        return textResponder('chunk 2 failed', 500, { 'content-type': 'text/plain' })(url, init);
      },
      25,
    );
    const result = await search({ limit: 2 });
    const out = structuredOf<ExhibitionsRun>(result);
    expect(textCalls).toBeGreaterThanOrEqual(2);
    expect(out.exhibitions.map((row) => row.id)).toEqual([1, 2]);
    expect(out.exhibitions[0]).not.toHaveProperty('documents');
    expect(out.exhibitions[1]).not.toHaveProperty('documents');
    // Appends after pagination notice on both surfaces.
    expect(out.notice).toBe(`More matches: call again with page 2. ${DEGRADED_NOTICE}`);
    expect(
      result.content.some(
        (block) =>
          block.type === 'text' &&
          block.text.includes(`More matches: call again with page 2. ${DEGRADED_NOTICE}`),
      ),
    ).toBe(true);
  });

  it('logs a degraded /texts/search failure at warning level', async () => {
    serveWithTexts(
      [exhibitionRecord(6362, { document_ids: [textUuid(1)] })],
      jsonResponder({}, 500),
    );
    const ctx = createMockContext({ errors: searchExhibitions.errors });
    const output = await searchExhibitions.handler(searchExhibitions.input.parse({}), ctx);
    expect(output.exhibitions).toHaveLength(1);
    expect(output.exhibitions[0]).not.toHaveProperty('documents');
    const log = ctx.log as MockContextLogger;
    expect(log.calls.some((call) => call.level === 'warning')).toBe(true);
  });

  it('rethrows caller cancellation during /texts/search instead of degrading', async () => {
    const controller = new AbortController();
    const reason = new DOMException('cancelled by caller', 'AbortError');
    const fetchFake = serveWithTexts(
      [exhibitionRecord(6362, { document_ids: [textUuid(1)] })],
      (url, init) => {
        controller.abort(reason);
        return hangingResponder(url, init);
      },
    );
    const result = await runToolContract(searchExhibitions, {} as never, {
      context: { signal: controller.signal },
    });
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(paths(fetchFake)).toEqual(['/exhibitions/search', '/texts/search']);
  });

  it('lets primary calls overtake queued secondary /texts/search chunks and degrades cleanly on pacer shed', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const ids = textIds(201, 1);
    const pacer = createPacer({ name: 'aic-test-exh-priority', minStartGapMs: 7_000 });
    installAicService(
      routedFetch({
        [EXHIBITIONS]: (url, init) => {
          order.push('/exhibitions/search');
          return jsonResponder(searchEnvelope([exhibitionRecord(6362, { document_ids: ids })], 1))(
            url,
            init,
          );
        },
        [TEXTS]: (url, init) => {
          order.push('/texts/search');
          return jsonResponder(
            searchEnvelope(requestedTextIds(url, init).map((id) => textRecord(id))),
          )(url, init);
        },
        '/api/v1/artworks/search': (url, init) => {
          order.push('/artworks/search');
          return jsonResponder(searchEnvelope([], 0))(url, init);
        },
      }),
      { pacer, retry: { baseDelayMs: 0, maxRetries: 0 } },
    );

    // Exhibition search succeeds immediately (slot 0), then queues 3 secondary /texts chunks.
    const exhibitionsPromise = search();
    await vi.advanceTimersByTimeAsync(1_000);
    // Primary artwork search arrives while chunk 1 is parked at t=7s and chunks 2-3 wait in #secondaryQueue.
    const primaryPromise = getAicService().searchArtworks(
      artworkParams({ query: 'monet' }),
      createMockContext(),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const [exhResult, artworkResult] = await Promise.all([exhibitionsPromise, primaryPromise]);
    expect(artworkResult.total).toBe(0);
    // Primary /artworks/search dispatched before the later secondary /texts/search chunk(s).
    const primaryIdx = order.indexOf('/artworks/search');
    expect(primaryIdx).toBeGreaterThan(0);
    expect(primaryIdx).toBeLessThanOrEqual(2);
    // Because chunk 3 waited past LINKED_LOAD_MAX_WAIT_MS (12 s) and shed, exhibitions degraded cleanly.
    const out = structuredOf<ExhibitionsRun>(exhResult);
    expect(out.exhibitions).toHaveLength(1);
    expect(out.exhibitions[0]).not.toHaveProperty('documents');
    expect(out.notice).toBe(DEGRADED_NOTICE);
  });

  it('rethrows RequestCancelled on service disposal and non-McpError failures during /texts/search instead of degrading', async () => {
    vi.useFakeTimers();
    const pacer = createPacer({ name: 'aic-test-exh-dispose', minStartGapMs: 7_000 });
    installAicService(
      routedFetch({
        [EXHIBITIONS]: jsonResponder(
          searchEnvelope([exhibitionRecord(6362, { document_ids: textIds(150, 1) })], 1),
        ),
        [TEXTS]: hangingResponder,
      }),
      { pacer, retry: { baseDelayMs: 0, maxRetries: 0 } },
    );
    const pending = runToolContract(searchExhibitions, {} as never);
    await vi.advanceTimersByTimeAsync(1_000);
    // Dispose the service while /texts/search chunks are queued with an unaborted caller signal.
    disposeAicService();
    const disposed = await pending;
    expect(errorOf(disposed).code).toBe(JsonRpcErrorCode.RequestCancelled);

    vi.useRealTimers();
    serveWithTexts([exhibitionRecord(6362, { document_ids: [textUuid(1)] })], []);
    const spy = vi
      .spyOn(getAicService(), 'getTexts')
      .mockRejectedValueOnce(new TypeError('unexpected programmer bug'));
    try {
      const ctx = createMockContext({ errors: searchExhibitions.errors });
      await expect(
        searchExhibitions.handler(searchExhibitions.input.parse({}), ctx),
      ).rejects.toThrow(TypeError);
    } finally {
      spy.mockRestore();
    }
  });
});
