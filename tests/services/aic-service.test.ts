/**
 * @fileoverview Tests for `AicService` through its constructor seams: status
 * classification, retry and deadline, pacer shed mapping, the byte ceiling,
 * cache TTLs per kind, request construction, `ids=` reordering and splitting
 * under the firewall's GET limit, and
 * normalization of sparse, placeholder, and markup-bearing upstream records.
 * @module tests/services/aic-service.test
 */

import { JsonRpcErrorCode, McpError, rateLimited } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { createPacer, logger, type Pacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AicClient, SEARCH_PREFERENCE, TTL_MS } from '@/services/aic/aic-client.js';
import { LINKED_LOAD_MAX_WAIT_MS } from '@/services/aic/aic-service.js';
import { PagedSearchSchema, VocabularySchema } from '@/services/aic/types.js';
import {
  API_ORIGIN,
  artworkParams,
  barrier,
  behindFirewall,
  byIdsResponder,
  createTestService,
  EXHIBITION_WHEN_FILTERS,
  emptyResponder,
  envelopeOfBytes,
  exhibitionFromClause,
  exhibitionToClause,
  GET_QUERY_LIMIT,
  hangingResponder,
  idsOf,
  idsOfWidth,
  jsonResponder,
  networkErrorResponder,
  numberedSearch,
  POST_BODY_LIMIT,
  queryParam,
  queryStringBytes,
  type Responder,
  rejection,
  rejectionOf,
  routedFetch,
  scriptedFetch,
  searchBodyOf,
  searchCallOf,
  streamingBody,
  TEST_CONTACT,
  TEST_VERSION,
  type TestService,
  textResponder,
  urlOfCall,
} from '../fixtures/aic-service-kit.js';
import {
  AGENT_LICENSE,
  ALT_IMAGE_ID,
  API_INVALID_LIMIT_BODY,
  API_INVALID_RESULTS_BODY,
  API_INVALID_SYNTAX_BODY,
  API_NOT_FOUND_BODY,
  API_OTHER_403_BODY,
  ARTWORK_LICENSE,
  agentRecord,
  aggregationEnvelope,
  artworkRecord,
  EDGE_BLOCK_HTML,
  ES_BAD_REQUEST_TEXT,
  envelope,
  exhibitionRecord,
  IIIF_URL,
  IMAGE_ID,
  imageRecord,
  imageUuid,
  inCopyrightArtworkRecord,
  LIVE_ENVELOPES,
  MOBILE_SOUND_LICENSE,
  mobileSoundRecord,
  NBSP,
  placeholderYearArtworkRecord,
  searchEnvelope,
  sectionRecord,
  soundRecord,
  soundUuid,
  sparseArtworkRecord,
  textRecord,
  textUuid,
} from '../fixtures/aic-upstream.js';

const MIB = 1024 * 1024;
const MINUTE = 60_000;

const makeCtx = () => createMockContext();

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// --- Status classification -------------------------------------------------------

describe('AicService status classification', () => {
  const search = (service: ReturnType<typeof createTestService>['service']) =>
    service.searchArtworks(artworkParams({ query: 'water' }), makeCtx());

  describe('failures that are not retried', () => {
    it.each([
      ['403 "Invalid limit"', API_INVALID_LIMIT_BODY],
      ['403 "Invalid number of results"', API_INVALID_RESULTS_BODY],
    ])('maps %s to page_beyond_window', async (_name, body) => {
      const { service, fetch } = createTestService(scriptedFetch(jsonResponder(body, 403)));
      const error = await rejection(search(service));
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({ reason: 'page_beyond_window', retryable: false });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('maps any other API 403 body to upstream_rejected_query', async () => {
      const { service, fetch } = createTestService(
        scriptedFetch(jsonResponder(API_OTHER_403_BODY, 403)),
      );
      const error = await rejection(search(service));
      expect(error.code).toBe(JsonRpcErrorCode.InternalError);
      expect(error.data).toMatchObject({
        reason: 'upstream_rejected_query',
        retryable: false,
        status: 403,
      });
      expect(error.message).toContain('Forbidden');
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('keeps the API 403 error string raw, on one line, and cut to 100 characters', async () => {
      const apiError = `Refused [x](https://x.test)\r\n# Injected <b>​${'y'.repeat(500)}`;
      const { service } = createTestService(
        scriptedFetch(jsonResponder({ ...API_OTHER_403_BODY, error: apiError }, 403)),
      );
      const error = await rejection(search(service));
      expect(error.data).toMatchObject({ reason: 'upstream_rejected_query' });
      expect(error.message).toBe(
        `The Art Institute API rejected the request this server built (HTTP 403, "Refused [x](https://x.test) # Injected <b>${'y'.repeat(56)}…").`,
      );
    });

    it('maps a 400 with a plain-text body served as JSON to upstream_rejected_query', async () => {
      const { service, fetch } = createTestService(
        scriptedFetch(textResponder(ES_BAD_REQUEST_TEXT, 400)),
      );
      const error = await rejection(search(service));
      expect(error.code).toBe(JsonRpcErrorCode.InternalError);
      expect(error.data).toMatchObject({
        reason: 'upstream_rejected_query',
        retryable: false,
        status: 400,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('keeps the 400 body, which names index internals, off the wire and in the process log only', async () => {
      const processLog = vi.spyOn(logger, 'debug');
      const { service } = createTestService(scriptedFetch(textResponder(ES_BAD_REQUEST_TEXT, 400)));
      const ctx = makeCtx();
      const error = await rejection(service.searchArtworks(artworkParams({ query: 'x' }), ctx));
      const wire = JSON.stringify({ message: error.message, data: error.data });
      expect(wire).not.toContain('root_cause');
      expect(wire).not.toContain('artic-test-index');
      expect(wire).not.toContain('search_phase_execution_exception');
      // ctx.log reaches the client as notifications/message, so the body never goes there.
      const clientLog = (ctx.log as MockContextLogger).calls.map((call) => JSON.stringify(call));
      expect(clientLog.some((entry) => entry.includes('artic-test-index'))).toBe(false);
      expect(processLog).toHaveBeenCalledWith(
        'Art Institute API rejected a request',
        expect.objectContaining({
          requestId: ctx.requestId,
          extra: expect.objectContaining({
            status: 400,
            body: expect.stringContaining('artic-test-index'),
          }),
        }),
      );
    });

    it('maps a 400 with the API JSON error body to upstream_rejected_query', async () => {
      const { service, fetch } = createTestService(
        scriptedFetch(jsonResponder(API_INVALID_SYNTAX_BODY, 400)),
      );
      const error = await rejection(service.getArtworks([1], [], makeCtx()));
      expect(error.data).toMatchObject({ reason: 'upstream_rejected_query', retryable: false });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it.each([404, 401, 405, 410, 418, 422])(
      'maps HTTP %s to upstream_rejected_query',
      async (status) => {
        const { service, fetch } = createTestService(
          scriptedFetch(jsonResponder(API_NOT_FOUND_BODY, status)),
        );
        const error = await rejection(search(service));
        expect(error.code).toBe(JsonRpcErrorCode.InternalError);
        expect(error.data).toMatchObject({
          reason: 'upstream_rejected_query',
          retryable: false,
          status,
        });
        expect(fetch).toHaveBeenCalledTimes(1);
      },
    );
  });

  describe('redirects', () => {
    const redirectTo = (status: number) => () =>
      new Response(null, {
        status,
        headers: { location: 'https://elsewhere.test/private?token=abc' },
      });

    it.each([301, 302, 303, 307, 308])(
      'fails an HTTP %s at once as ServiceUnavailable, naming the status but not the target',
      async (status) => {
        const { service, fetch } = createTestService(scriptedFetch(redirectTo(status)));
        const error = await rejection(search(service));
        expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(error.data).toMatchObject({ retryable: false, status });
        expect(error.message).toContain(`HTTP ${status}`);
        expect(JSON.stringify({ message: error.message, data: error.data })).not.toContain(
          'elsewhere.test',
        );
        expect(fetch).toHaveBeenCalledTimes(1);
      },
    );

    it('leaves the shared cooldown open, so other calls are not held back', async () => {
      const pacer = createPacer({
        name: 'aic-test-cooldown-redirect',
        cooldown: { baseMs: MINUTE, maxMs: MINUTE },
      });
      const { service } = createTestService(scriptedFetch(redirectTo(302)), { pacer });
      await rejection(search(service));
      expect(pacer.cooldown.remainingMs).toBe(0);
      pacer.dispose();
    });
  });

  describe('edge firewall blocks', () => {
    it('maps a 403 without the API JSON body to request_blocked, without retrying', async () => {
      const { service, fetch } = createTestService(
        scriptedFetch(textResponder(EDGE_BLOCK_HTML, 403, { 'content-type': 'text/html' })),
      );
      const error = await rejection(search(service));
      expect(error.code).toBe(JsonRpcErrorCode.Forbidden);
      expect(error.data).toMatchObject({
        reason: 'request_blocked',
        retryable: false,
        status: 403,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['an empty body', ''],
      ['JSON of another shape', '{"message":"slow down"}'],
      ['a status that is not a number', '{"status":"403","error":"Forbidden"}'],
      ['an error that is not a string', '{"status":403,"error":{"code":1}}'],
      ['a JSON array', '[]'],
    ])('treats a 403 with %s as an edge block', async (_name, text) => {
      const { service } = createTestService(scriptedFetch(textResponder(text, 403)));
      const error = await rejection(search(service));
      expect(error.data).toMatchObject({ reason: 'request_blocked', retryable: false });
    });

    it('leaves the shared cooldown open, so other calls are not held back', async () => {
      const pacer = createPacer({
        name: 'aic-test-cooldown',
        cooldown: { baseMs: MINUTE, maxMs: MINUTE },
      });
      const { service, fetch } = createTestService(
        scriptedFetch(
          textResponder(EDGE_BLOCK_HTML, 403, { 'content-type': 'text/html' }),
          jsonResponder(searchEnvelope([artworkRecord(1)])),
        ),
        { pacer },
      );
      const ctx = makeCtx();
      const blocked = await rejection(
        service.searchArtworks(artworkParams({ query: '<script>alert(1)</script>' }), ctx),
      );
      expect(blocked.data).toMatchObject({ reason: 'request_blocked' });
      expect(pacer.cooldown.remainingMs).toBe(0);
      const next = await service.searchArtworks(artworkParams({ query: 'water' }), ctx);
      expect(next.artworks).toHaveLength(1);
      expect(fetch).toHaveBeenCalledTimes(2);
      pacer.dispose();
    });

    it('closes the shared cooldown on a 429, unlike an edge block', async () => {
      const pacer = createPacer({
        name: 'aic-test-cooldown-429',
        cooldown: { baseMs: MINUTE, maxMs: MINUTE },
      });
      const { service } = createTestService(scriptedFetch(jsonResponder({}, 429)), {
        pacer,
        retry: { baseDelayMs: 0, maxRetries: 0 },
      });
      await rejection(search(service));
      expect(pacer.cooldown.remainingMs).toBeGreaterThan(0);
      pacer.dispose();
    });
  });

  describe('throttling', () => {
    it('maps 429 to rate_limited and retries up to the attempt budget', async () => {
      const { service, fetch } = createTestService(scriptedFetch(jsonResponder({}, 429)));
      const error = await rejection(search(service));
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data).toMatchObject({ reason: 'rate_limited', status: 429 });
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('carries retryAfter from a numeric Retry-After header', async () => {
      const { service, fetch } = createTestService(
        scriptedFetch(jsonResponder({}, 429, { 'retry-after': '0' })),
      );
      const error = await rejection(search(service));
      expect(error.data?.retryAfter).toBe(0);
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('fails fast on a Retry-After longer than the retry budget, keeping retryAfter', async () => {
      const { service, fetch } = createTestService(
        scriptedFetch(jsonResponder({}, 429, { 'retry-after': '30' })),
      );
      const error = await rejection(search(service));
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data).toMatchObject({ reason: 'rate_limited', retryAfter: 30 });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('carries an HTTP-date Retry-After as the string it arrived as', async () => {
      const date = 'Wed, 21 Oct 2099 07:28:00 GMT';
      const { service } = createTestService(
        scriptedFetch(jsonResponder({}, 429, { 'retry-after': date })),
      );
      const error = await rejection(search(service));
      expect(error.data?.retryAfter).toBe(date);
    });

    it('omits retryAfter when there is no Retry-After header or it is blank', async () => {
      const bare = createTestService(scriptedFetch(jsonResponder({}, 429)));
      expect(await rejection(search(bare.service))).toHaveProperty('data.reason', 'rate_limited');
      const blank = createTestService(
        scriptedFetch(jsonResponder({}, 429, { 'retry-after': '  ' })),
      );
      const error = await rejection(search(blank.service));
      expect(error.data).not.toHaveProperty('retryAfter');
    });

    it('recovers when the throttle clears within the retry budget', async () => {
      const { service, fetch } = createTestService(
        scriptedFetch(jsonResponder({}, 429), jsonResponder(searchEnvelope([artworkRecord(1)]))),
      );
      const result = await search(service);
      expect(result.artworks).toHaveLength(1);
      expect(fetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('transient failures', () => {
    it.each([500, 502, 503, 504])(
      'maps HTTP %s to ServiceUnavailable after three attempts',
      async (status) => {
        const { service, fetch } = createTestService(scriptedFetch(jsonResponder({}, status)));
        const error = await rejection(search(service));
        expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(error.data).toMatchObject({ status });
        expect(fetch).toHaveBeenCalledTimes(3);
      },
    );

    it('recovers from a 5xx on a later attempt', async () => {
      const { service, fetch } = createTestService(
        scriptedFetch(jsonResponder({}, 503), jsonResponder({}, 500), emptyResponder),
      );
      await expect(search(service)).resolves.toMatchObject({ artworks: [], total: 0 });
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('maps a network failure to ServiceUnavailable, keeping the cause', async () => {
      const { service, fetch } = createTestService(
        scriptedFetch(networkErrorResponder('connect ECONNRESET')),
      );
      const error = await rejection(search(service));
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.message).toContain('connect ECONNRESET');
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('honors retry.maxRetries', async () => {
      const none = createTestService(scriptedFetch(jsonResponder({}, 500)), {
        retry: { baseDelayMs: 0, maxRetries: 0 },
      });
      await rejection(search(none.service));
      expect(none.fetch).toHaveBeenCalledTimes(1);
      const five = createTestService(scriptedFetch(jsonResponder({}, 500)), {
        retry: { baseDelayMs: 0, maxRetries: 4 },
      });
      await rejection(search(five.service));
      expect(five.fetch).toHaveBeenCalledTimes(5);
    });
  });

  describe('unreadable 2xx bodies', () => {
    it.each([
      ['a non-JSON body', textResponder('<html>maintenance</html>', 200)],
      ['an empty body', textResponder('', 200)],
      ['a 204 with no content', () => new Response(null, { status: 204 })],
      ['a JSON array', jsonResponder([])],
      ['an object with no data array', jsonResponder({ info: {} })],
      ['data that is not an array', jsonResponder({ data: 'nope' })],
      ['null data', jsonResponder({ data: null })],
      ['a JSON null', textResponder('null', 200)],
      ['a truncated JSON body', textResponder('{"data":[{"id":1', 200)],
      ['an empty data array without pagination', jsonResponder({ data: [] })],
      ['rows without pagination', jsonResponder(envelope([artworkRecord(111628)]))],
      [
        'rows that are null or carry no id',
        jsonResponder(searchEnvelope([null, { title: 'Nighthawks' }], 2)),
      ],
    ])('maps %s to ServiceUnavailable (unreadable response)', async (_name, responder) => {
      const { service, fetch } = createTestService(scriptedFetch(responder));
      const error = await rejection(search(service));
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.message).toContain('unreadable response');
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('classifies by body, not content-type: valid JSON served as text/plain succeeds', async () => {
      const { service } = createTestService(
        scriptedFetch(
          textResponder(JSON.stringify(searchEnvelope([artworkRecord(1)])), 200, {
            'content-type': 'text/plain',
          }),
        ),
      );
      await expect(search(service)).resolves.toMatchObject({ total: 1 });
    });

    it('accepts an envelope with an empty data array and a zero total', async () => {
      const { service } = createTestService(
        scriptedFetch(jsonResponder({ data: [], pagination: { total: 0 } })),
      );
      await expect(search(service)).resolves.toMatchObject({
        artworks: [],
        total: 0,
        license_text: '',
      });
    });
  });
});

// --- Response schemas ---------------------------------------------------------------------

describe('AicService response schemas', () => {
  type Service = TestService['service'];
  const ctx = makeCtx();
  const terms = (buckets: unknown[] = [], sumOtherDocCount = 0) => ({
    buckets,
    sum_other_doc_count: sumOtherDocCount,
  });
  const topHits = (sources: unknown[] = []) => ({
    hits: { hits: sources.map((_source) => ({ _source })) },
  });
  const facetBody = (aggregations: Record<string, unknown>) =>
    searchEnvelope([], 0, { aggregations });

  /** Every reader of an upstream body, named for the response shape its request selects. */
  const readers = {
    'artwork search': (s: Service) => s.searchArtworks(artworkParams(), ctx),
    'artwork search with facets': (s: Service) =>
      s.searchArtworks(artworkParams({ facets: ['department', 'artist'] }), ctx),
    'agent search': (s: Service) =>
      s.searchAgents({ query: 'monet', artists_only: false, limit: 10, page: 1 }, ctx),
    'exhibition search': (s: Service) =>
      s.searchExhibitions({ sort: 'start_desc', when: 'any', limit: 10, page: 1 }, ctx),
    'audio-guide search': (s: Service) =>
      s.searchMobileSounds({ query: 'monet', limit: 2, page: 1 }, ctx),
    'artist work stats': (s: Service) => s.artistWorkStats([35809], ctx),
    vocabulary: (s: Service) =>
      s.aggregate('subject_titles.keyword', { public_domain_only: false }, ctx),
    'artworks by id': (s: Service) => s.getArtworks([111628], [], ctx),
    'agents by id': (s: Service) => s.getAgents([35809], ctx),
    'sounds by id': (s: Service) => s.getSounds([soundUuid(1)], ctx),
    'texts by id': (s: Service) => s.getTexts([textUuid(1)], ctx),
    'sections by id': (s: Service) => s.getSections([421375], ctx),
  } satisfies Record<string, (s: Service) => Promise<unknown>>;
  type Reader = keyof typeof readers;

  const REJECTED: [Reader, string, unknown][] = [
    ['artwork search', 'rows without pagination', envelope([artworkRecord(111628)])],
    ['artwork search', 'pagination without a total', { data: [], pagination: {} }],
    ['artwork search', 'a total left undefined', { data: [], pagination: { total: undefined } }],
    ['artwork search', 'a null total', { data: [], pagination: { total: null } }],
    ['artwork search', 'a string total', { data: [], pagination: { total: 'many' } }],
    ['artwork search', 'a fractional total', { data: [], pagination: { total: 1.5 } }],
    ['artwork search', 'a negative total', { data: [], pagination: { total: -1 } }],
    ['artwork search', 'null pagination', { data: [], pagination: null }],
    ['artwork search', 'a null row', searchEnvelope([null, artworkRecord(1)], 2)],
    ['artwork search', 'a row without an id', searchEnvelope([{ title: 'Nighthawks' }], 1)],
    ['artwork search', 'a string id', searchEnvelope([artworkRecord(1, { id: '111628' })], 1)],
    ['artwork search', 'a fractional id', searchEnvelope([artworkRecord(1, { id: 1.5 })], 1)],
    ['artwork search with facets', 'no aggregations', searchEnvelope([], 0)],
    ['artwork search with facets', 'a requested facet missing', facetBody({ department: terms() })],
    [
      'artwork search with facets',
      'an aggregation without buckets',
      facetBody({ department: { sum_other_doc_count: 0 }, artist: terms() }),
    ],
    [
      'artwork search with facets',
      'an aggregation without its remainder count',
      facetBody({ department: { buckets: [] }, artist: terms() }),
    ],
    [
      'artwork search with facets',
      'a boolean bucket key',
      facetBody({ department: terms([{ key: true, doc_count: 1 }]), artist: terms() }),
    ],
    [
      'artwork search with facets',
      'a bucket without a count',
      facetBody({ department: terms([{ key: 'Prints and Drawings' }]), artist: terms() }),
    ],
    [
      'artwork search with facets',
      'an artist bucket without its label hits',
      facetBody({ department: terms(), artist: terms([{ key: 900, doc_count: 1 }]) }),
    ],
    [
      'artwork search with facets',
      'an artist label without hits.hits',
      facetBody({
        department: terms(),
        artist: terms([{ key: 900, doc_count: 1, label: { hits: { total: 1 } } }]),
      }),
    ],
    [
      'artwork search with facets',
      'an artist label hit that is null',
      facetBody({
        department: terms(),
        artist: terms([{ key: 900, doc_count: 1, label: { hits: { hits: [null] } } }]),
      }),
    ],
    ['agent search', 'rows without pagination', envelope([agentRecord(35809)])],
    ['agent search', 'a string id', searchEnvelope([agentRecord(35809, { id: '35809' })], 1)],
    ['exhibition search', 'rows without pagination', envelope([exhibitionRecord(9036)])],
    ['audio-guide search', 'rows without pagination', envelope([mobileSoundRecord(1675)])],
    ['artist work stats', 'no aggregations', { data: [], pagination: { total: 46 } }],
    [
      'artist work stats',
      'a bucket without its works hits',
      aggregationEnvelope('by_artist', [{ key: 35809, doc_count: 46 }]),
    ],
    [
      'artist work stats',
      'works without hits.hits',
      aggregationEnvelope('by_artist', [{ key: 35809, doc_count: 46, works: { hits: {} } }]),
    ],
    [
      'artist work stats',
      'an aggregation without its remainder count',
      searchEnvelope([], 0, { aggregations: { by_artist: { buckets: [] } } }),
    ],
    ['vocabulary', 'no aggregations', { data: [], pagination: { total: 133425 } }],
    [
      'vocabulary',
      'an aggregation without its remainder count',
      searchEnvelope([], 0, { aggregations: { v: { buckets: [] } } }),
    ],
    ['vocabulary', 'an object bucket key', aggregationEnvelope('v', [{ key: {}, doc_count: 1 }])],
    [
      'vocabulary',
      'a fractional count',
      aggregationEnvelope('v', [{ key: 'landscape', doc_count: 1.5 }]),
    ],
    ['artworks by id', 'a row without an id', envelope([{ title: 'Nighthawks' }])],
    ['artworks by id', 'a string id', envelope([artworkRecord(1, { id: '111628' })])],
    ['agents by id', 'a null id', envelope([agentRecord(35809, { id: null })])],
    ['sounds by id', 'a numeric id', envelope([soundRecord(soundUuid(1), { id: 5 })])],
    ['sounds by id', 'a null row', envelope([null, soundRecord(soundUuid(1))])],
    ['texts by id', 'a numeric id', envelope([textRecord(textUuid(1), { id: 5 })])],
    ['sections by id', 'a string id', envelope([sectionRecord(421375, { id: '421375' })])],
    [
      'sections by id',
      'an id past the safe integers',
      envelope([sectionRecord(421375, { id: 2 ** 53 })]),
    ],
  ];

  it.each(REJECTED)(
    '%s: fails a body with %s as unreadable, retried and never cached',
    async (reader, _shape, body) => {
      const { service, fetch } = createTestService(scriptedFetch(jsonResponder(body)));
      const error = await rejection(readers[reader](service));
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.message).toContain(
        'The Art Institute API sent an unreadable response (HTTP 200, not the expected JSON envelope).',
      );
      expect(fetch).toHaveBeenCalledTimes(3);
      await rejection(readers[reader](service));
      expect(fetch).toHaveBeenCalledTimes(6);
    },
  );

  it.each(Object.keys(readers) as Reader[])(
    '%s: fails a JSON null and invalid JSON as unreadable',
    async (reader) => {
      for (const responder of [textResponder('null'), textResponder('{"data":[')]) {
        const { service, fetch } = createTestService(scriptedFetch(responder));
        const error = await rejection(readers[reader](service));
        expect(error.message).toContain('not the expected JSON envelope');
        expect(fetch).toHaveBeenCalledTimes(3);
      }
    },
  );

  const ACCEPTED: [Reader, string, unknown][] = [
    [
      'artwork search',
      'a counts-only page, whose total_pages and current_page are null',
      {
        pagination: { total: 0, limit: 0, offset: 0, total_pages: null, current_page: null },
        data: [],
      },
    ],
    [
      'artwork search',
      'fields it does not read',
      {
        ...searchEnvelope([artworkRecord(1, { _score: 3.2, color: { h: 1 } })], 1),
        preference: null,
      },
    ],
    [
      'artwork search with facets',
      'zero matches, every requested aggregation with no buckets',
      facetBody({ department: terms(), artist: terms() }),
    ],
    [
      'artwork search with facets',
      'string keys, number keys, and an artist label with no hits',
      facetBody({
        department: terms([{ key: 'Arts of the Americas', doc_count: 3 }], 0),
        artist: terms([{ key: 34996, doc_count: 2, label: topHits() }], 2),
      }),
    ],
    ['agent search', 'a page of agents', searchEnvelope([agentRecord(35809)], 1)],
    ['exhibition search', 'a page of exhibitions', searchEnvelope([exhibitionRecord(9036)], 1)],
    ['audio-guide search', 'a page of stops', searchEnvelope([mobileSoundRecord(1675)], 1)],
    [
      'artist work stats',
      'no pagination and no bucket for the agent',
      { data: [], aggregations: { by_artist: terms() } },
    ],
    [
      'vocabulary',
      'no pagination, with string and number keys',
      {
        data: [],
        aggregations: {
          v: terms([
            { key: 'landscape', doc_count: 2 },
            { key: 240, doc_count: 1 },
          ]),
        },
      },
    ],
    ['artworks by id', 'no pagination', envelope([artworkRecord(111628)])],
    ['agents by id', 'no pagination', envelope([agentRecord(35809)])],
    ['sounds by id', 'no pagination', envelope([soundRecord(soundUuid(1))])],
    ['texts by id', 'no pagination', envelope([textRecord(textUuid(1))])],
    ['sections by id', 'no pagination', envelope([sectionRecord(421375)])],
  ];

  it.each(ACCEPTED)('%s: reads a body with %s', async (reader, _shape, body) => {
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(body)));
    await expect(readers[reader](service)).resolves.toBeDefined();
    await readers[reader](service);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(Object.keys(readers) as Reader[])(
    '%s: reads the envelope shape the live API serves',
    async (reader) => {
      const { service } = createTestService(scriptedFetch(jsonResponder(LIVE_ENVELOPES[reader])));
      await expect(readers[reader](service)).resolves.toBeDefined();
    },
  );

  it('reads the live counts and labels, not defaults', async () => {
    const run = async <R extends Reader>(reader: R) => {
      const { service } = createTestService(scriptedFetch(jsonResponder(LIVE_ENVELOPES[reader])));
      return (await readers[reader](service)) as Awaited<ReturnType<(typeof readers)[R]>>;
    };
    const facets = await run('artwork search with facets');
    expect(facets.total).toBe(8);
    expect(facets.facets?.artist).toEqual([
      { artist_id: 34996, count: 4, name: 'Synthetic Artist' },
    ]);
    const stats = await run('artist work stats');
    expect(stats.get(35809)).toMatchObject({ artwork_count: 46, sample_works: [{ id: 14598 }] });
    const vocabulary = await run('vocabulary');
    expect(vocabulary.buckets).toHaveLength(2);
    expect(vocabulary.sum_other_doc_count).toBe(0);
  });

  it('parses a fetched body once and reads a cache hit back without parsing it again', async () => {
    const parses = [vi.spyOn(VocabularySchema, 'safeParse'), vi.spyOn(VocabularySchema, 'parse')];
    const { service, fetch } = createTestService(
      scriptedFetch(jsonResponder(LIVE_ENVELOPES.vocabulary)),
    );
    const first = await readers.vocabulary(service);
    const second = await readers.vocabulary(service);
    expect(second).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(parses.reduce((total, spy) => total + spy.mock.calls.length, 0)).toBe(1);
  });

  it('recovers when a later attempt returns a body that matches', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(
        jsonResponder(envelope([artworkRecord(111628)])),
        jsonResponder(searchEnvelope([artworkRecord(111628)], 1)),
      ),
    );
    const result = await service.searchArtworks(artworkParams(), ctx);
    expect(result.total).toBe(1);
    expect(result.artworks.map((artwork) => artwork.id)).toEqual([111628]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('caches the body that matched, not the one that failed before it', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(
        jsonResponder({ data: [], pagination: { total: 133425 } }),
        jsonResponder(aggregationEnvelope('v', [{ key: 'landscape', doc_count: 9 }])),
      ),
      { retry: { baseDelayMs: 0, maxRetries: 0 } },
    );
    const run = () =>
      service.aggregate('subject_titles.keyword', { public_domain_only: false }, ctx);
    await rejection(run());
    const second = await run();
    const third = await run();
    expect(second.buckets).toEqual([{ key: 'landscape', doc_count: 9 }]);
    expect(third).toEqual(second);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps the schema's findings off the caller's error and in the process log only", async () => {
    const processLog = vi.spyOn(logger, 'debug');
    const logCtx = makeCtx();
    const { service } = createTestService(
      scriptedFetch(jsonResponder({ data: [{ id: 'not-a-number' }], pagination: {} })),
      { retry: { baseDelayMs: 0, maxRetries: 0 } },
    );
    const error = await rejection(service.searchArtworks(artworkParams(), logCtx));
    expect(error.message).toBe(
      'The Art Institute API sent an unreadable response (HTTP 200, not the expected JSON envelope). (failed after 1 attempt)',
    );
    expect(error.data).toMatchObject({ status: 200 });
    expect(JSON.stringify(error.data)).not.toMatch(/pagination|not-a-number|expected|issues/);
    const clientLog = (logCtx.log as MockContextLogger).calls;
    expect(JSON.stringify(clientLog)).not.toMatch(/pagination|data\.0\.id/);
    expect(processLog).toHaveBeenCalledWith(
      'Art Institute API response did not match its schema',
      expect.objectContaining({
        requestId: logCtx.requestId,
        extra: expect.objectContaining({
          path: '/artworks/search',
          status: 200,
          issues: expect.arrayContaining([
            expect.stringMatching(/^data\.0\.id: /),
            expect.stringMatching(/^pagination\.total: /),
          ]),
        }),
      }),
    );
  });
});

// --- Request construction ----------------------------------------------------------

describe('AicService request boundary', () => {
  it('sends GET requests to the API host with the courtesy and Accept headers', async () => {
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(searchEnvelope([]))));
    await service.searchArtworks(artworkParams(), makeCtx());
    const [url, init] = fetch.mock.calls[0] ?? [];
    const sent = new URL(url ?? '');
    expect(`${sent.origin}${sent.pathname}`).toBe(`${API_ORIGIN}/api/v1/artworks/search`);
    expect(sent.searchParams.has('params')).toBe(true);
    const headers = init?.headers as Record<string, string>;
    expect(headers['AIC-User-Agent']).toBe(
      `art-institute-chicago-mcp-server/${TEST_VERSION} (${TEST_CONTACT})`,
    );
    expect(headers.Accept).toBe('application/json');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.method).toBeUndefined();
  });

  it('asks fetch to hand back a redirect rather than follow it', async () => {
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(searchEnvelope([]))));
    await service.searchArtworks(artworkParams(), makeCtx());
    expect(fetch.mock.calls[0]?.[1]?.redirect).toBe('manual');
  });

  it('builds search params only from the fixed top-level key allowlist', async () => {
    const allowed = new Set([
      'q',
      'query',
      'sort',
      'page',
      'from',
      'limit',
      'fields',
      'aggs',
      'preference',
    ]);
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    const ctx = makeCtx();
    await service.searchArtworks(
      artworkParams({
        query: 'q',
        artist: 'a',
        department: 'd',
        year_from: 1,
        year_to: 2,
        public_domain_only: true,
        facets: ['department', 'artist'],
        sort: 'date_asc',
      }),
      ctx,
    );
    await service.searchAgents(
      { query: 'a', artists_only: true, born_from: 1, limit: 10, page: 1 },
      ctx,
    );
    await service.searchExhibitions(
      { query: 'a', sort: 'relevance', when: 'current', limit: 10, page: 1 },
      ctx,
    );
    await service.searchMobileSounds({ query: 'a', limit: 5, page: 1 }, ctx);
    await service.aggregate(
      'department_title.keyword',
      { include: '.*', public_domain_only: true },
      ctx,
    );
    await service.artistWorkStats([1, 2], ctx);
    expect(fetch).toHaveBeenCalledTimes(6);
    for (let call = 0; call < 6; call++) {
      for (const key of Object.keys(searchBodyOf(urlOfCall(fetch, call)))) {
        expect(allowed.has(key), `unexpected key ${key} in call ${call}`).toBe(true);
      }
    }
  });

  it('percent-encodes the params JSON so the query text cannot break out of the URL', async () => {
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(searchEnvelope([]))));
    const query = 'a&b=c#d "quoted" é ?x';
    await service.searchArtworks(artworkParams({ query }), makeCtx());
    const url = new URL(urlOfCall(fetch));
    expect([...url.searchParams.keys()]).toEqual(['params']);
    expect(url.hash).toBe('');
    const body = searchBodyOf(urlOfCall(fetch));
    expect(body.query).toEqual({
      bool: { must: [{ simple_query_string: { query, default_operator: 'and' } }] },
    });
    expect(body.q).toBe('a&b=c#d quoted é ?x');
  });
});

// --- Ranking text (q) -------------------------------------------------------------------

describe('AicService ranking text', () => {
  type Service = ReturnType<typeof createTestService>['service'];
  const ctx = makeCtx();
  const sqs = (query: string, fields?: string[]) => ({
    simple_query_string: { query, ...(fields ? { fields } : {}), default_operator: 'and' },
  });
  const NAME_FIELDS = ['title', 'alt_titles', 'sort_title'];

  /** Each search method, its route, and the body it sends for `query` once `q` is set aside. */
  const endpoints = [
    [
      'searchArtworks',
      '/api/v1/artworks/search',
      (s: Service, query: string) => s.searchArtworks(artworkParams({ query }), ctx),
      (query: string) => ({
        query: { bool: { must: [sqs(query)] } },
        page: 1,
        limit: 10,
        fields: expect.any(String),
        preference: SEARCH_PREFERENCE,
      }),
    ],
    [
      'searchExhibitions',
      '/api/v1/exhibitions/search',
      (s: Service, query: string) =>
        s.searchExhibitions({ query, sort: 'relevance', when: 'any', limit: 10, page: 1 }, ctx),
      (query: string) => ({
        query: { bool: { must: [sqs(query)] } },
        page: 1,
        limit: 10,
        fields: expect.any(String),
        preference: SEARCH_PREFERENCE,
      }),
    ],
    [
      'searchAgents',
      '/api/v1/agents/search',
      (s: Service, query: string) =>
        s.searchAgents({ query, artists_only: true, limit: 10, page: 1 }, ctx),
      (query: string) => ({
        query: {
          bool: { must: [sqs(query, NAME_FIELDS)], filter: [{ term: { is_artist: true } }] },
        },
        page: 1,
        limit: 10,
        fields: expect.any(String),
        preference: SEARCH_PREFERENCE,
      }),
    ],
    [
      'searchMobileSounds',
      '/api/v1/mobile-sounds/search',
      (s: Service, query: string) => s.searchMobileSounds({ query, limit: 5, page: 1 }, ctx),
      (query: string) => ({
        query: { bool: { must: [sqs(query)] } },
        page: 1,
        limit: 5,
        fields: expect.any(String),
        preference: SEARCH_PREFERENCE,
      }),
    ],
  ] as const;

  it.each(endpoints)(
    '%s filters on the query as typed and ranks on its text without quotes or numbers',
    async (_name, path, call, rest) => {
      const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
      const query = '"van gogh" | monet 1889';
      await call(service, query);
      expect(new URL(urlOfCall(fetch)).pathname).toBe(path);
      expect(searchBodyOf(urlOfCall(fetch))).toEqual({ q: 'van gogh | monet', ...rest(query) });
    },
  );

  it.each(endpoints)(
    '%s sends no q when no ranking text remains, keeping the must clause',
    async (_name, _path, call, rest) => {
      const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
      for (const query of ['"1889"', '#facade']) await call(service, query);
      expect(searchBodyOf(urlOfCall(fetch, 0))).toEqual(rest('"1889"'));
      expect(searchBodyOf(urlOfCall(fetch, 1))).toEqual(rest('#facade'));
    },
  );

  it.each(endpoints)(
    '%s leaves stop words out of an every-field must clause only, ranking on the query as typed',
    async (name, _path, call, rest) => {
      const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
      const query = 'Bruegel the Elder';
      await call(service, query);
      const must = name === 'searchAgents' ? query : 'Bruegel Elder';
      expect(searchBodyOf(urlOfCall(fetch))).toEqual({ q: query, ...rest(must) });
    },
  );

  it.each(endpoints)(
    '%s handles AND joins only in every-field clauses, preserving the original ranking text',
    async (name, _path, call, rest) => {
      const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
      const query = 'monet+the';
      await call(service, query);
      const must = name === 'searchAgents' ? query : 'monet';
      expect(searchBodyOf(urlOfCall(fetch))).toEqual({ q: query, ...rest(must) });
    },
  );

  it.each(endpoints)(
    '%s leaves lone punctuation out of an every-field must clause only, ranking on the query as typed',
    async (name, _path, call, rest) => {
      const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
      const query = 'Currier & the Ives';
      await call(service, query);
      const must = name === 'searchAgents' ? query : 'Currier Ives';
      expect(searchBodyOf(urlOfCall(fetch))).toEqual({ q: query, ...rest(must) });
    },
  );

  it.each(endpoints)(
    '%s leaves a word beside a parenthesis out of an every-field must clause only, keeping the parentheses',
    async (name, _path, call, rest) => {
      const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
      const queries = [
        ['Vogue Cover (Jean Patchett), New York', 'Vogue Cover (Jean Patchett)New York'],
        ['Lucie Degas (The Uncle and Cousin)', 'Lucie Degas (Uncle Cousin)'],
      ] as const;
      for (const [query] of queries) await call(service, query);
      queries.forEach(([query, everyField], index) => {
        const must = name === 'searchAgents' ? query : everyField;
        expect(searchBodyOf(urlOfCall(fetch, index))).toEqual({ q: query, ...rest(must) });
      });
    },
  );

  it.each(endpoints)(
    '%s sends a must clause of only stop words and operators as typed',
    async (_name, _path, call, rest) => {
      const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
      const query = 'the | a';
      await call(service, query);
      expect(searchBodyOf(urlOfCall(fetch)).query).toEqual(rest(query).query);
    },
  );

  it('keeps q off date-sorted artwork and start-sorted exhibition searches', async () => {
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    await service.searchArtworks(artworkParams({ query: '"water lilies"', sort: 'date_asc' }), ctx);
    await service.searchExhibitions(
      { query: '"water lilies"', sort: 'start_asc', when: 'any', limit: 10, page: 1 },
      ctx,
    );
    expect(searchBodyOf(urlOfCall(fetch, 0))).not.toHaveProperty('q');
    expect(searchBodyOf(urlOfCall(fetch, 1))).not.toHaveProperty('q');
  });

  describe('decomposed (NFD) free text', () => {
    const chars = (...codePoints: number[]) => String.fromCodePoint(...codePoints);
    /** `"café" crème` precomposed (NFC), the form the index stores, its ranking text, and the query decomposed (NFD). */
    const NFC_QUERY = `"caf${chars(0xe9)}" cr${chars(0xe8)}me`;
    const NFC_RANKING = `caf${chars(0xe9)} cr${chars(0xe8)}me`;
    const NFD_QUERY = `"cafe${chars(0x301)}" cre${chars(0x300)}me`;
    const NFC_ARTIST = `Jean-L${chars(0xe9)}on G${chars(0xe9)}r${chars(0xf4)}me`;
    const NFD_ARTIST = `Jean-Le${chars(0x301)}on Ge${chars(0x301)}ro${chars(0x302)}me`;
    const artistClause = (query: string) => ({
      match: { artist_titles: { query, operator: 'and' } },
    });

    it.each(endpoints)(
      '%s sends a composed (NFC) query as typed in the must clause and q',
      async (_name, _path, call, rest) => {
        const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
        await call(service, NFC_QUERY);
        expect(searchBodyOf(urlOfCall(fetch))).toEqual({ q: NFC_RANKING, ...rest(NFC_QUERY) });
      },
    );

    it.each(endpoints)(
      '%s sends a decomposed (NFD) query byte for byte as its composed twin',
      async (_name, _path, call, rest) => {
        expect(NFD_QUERY.normalize('NFC')).toBe(NFC_QUERY);
        expect(NFD_QUERY).not.toBe(NFC_QUERY);
        const nfc = createTestService(scriptedFetch(emptyResponder));
        await call(nfc.service, NFC_QUERY);
        const nfd = createTestService(scriptedFetch(emptyResponder));
        await call(nfd.service, NFD_QUERY);
        expect(urlOfCall(nfd.fetch)).toBe(urlOfCall(nfc.fetch));
        expect(searchBodyOf(urlOfCall(nfd.fetch))).toEqual({
          q: NFC_RANKING,
          ...rest(NFC_QUERY),
        });
      },
    );

    it('searchArtworks sends a composed (NFC) artist as typed in its match clause', async () => {
      const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
      await service.searchArtworks(artworkParams({ artist: NFC_ARTIST }), ctx);
      expect(searchBodyOf(urlOfCall(fetch)).query).toEqual({
        bool: { filter: [artistClause(NFC_ARTIST)] },
      });
    });

    it('searchArtworks sends a decomposed (NFD) artist byte for byte as its composed twin', async () => {
      expect(NFD_ARTIST.normalize('NFC')).toBe(NFC_ARTIST);
      expect(NFD_ARTIST).not.toBe(NFC_ARTIST);
      const nfc = createTestService(scriptedFetch(emptyResponder));
      await nfc.service.searchArtworks(artworkParams({ artist: NFC_ARTIST }), ctx);
      const nfd = createTestService(scriptedFetch(emptyResponder));
      await nfd.service.searchArtworks(artworkParams({ artist: NFD_ARTIST }), ctx);
      expect(urlOfCall(nfd.fetch)).toBe(urlOfCall(nfc.fetch));
      expect(searchBodyOf(urlOfCall(nfd.fetch)).query).toEqual({
        bool: { filter: [artistClause(NFC_ARTIST)] },
      });
    });
  });

  describe('curly double quotes and guillemets', () => {
    it.each(endpoints)(
      '%s normalizes curly double quotes and guillemets to match straight quotes in must and q',
      async (_name, _path, call, rest) => {
        const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
        for (const query of ['“blue vase”', '«blue vase»', '„blue vase“', '„blue vase”']) {
          await call(service, query);
        }
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(searchBodyOf(urlOfCall(fetch))).toEqual({ q: 'blue vase', ...rest('"blue vase"') });
      },
    );

    it.each(endpoints)(
      '%s omits q for curly-quoted digits and hex colors while keeping the straight-quoted phrase',
      async (_name, _path, call, rest) => {
        const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
        await call(service, '“1884”');
        await call(service, '“#facade”');
        expect(searchBodyOf(urlOfCall(fetch, 0))).toEqual(rest('"1884"'));
        expect(searchBodyOf(urlOfCall(fetch, 1))).toEqual(rest('"#facade"'));
      },
    );

    it.each(endpoints)(
      '%s keeps stop words inside curly-quoted phrases and strips them outside on every-field searches',
      async (name, _path, call, rest) => {
        const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
        await call(service, '“the blue vase” of the');
        const must = name === 'searchAgents' ? '"the blue vase" of the' : '"the blue vase"';
        expect(searchBodyOf(urlOfCall(fetch))).toEqual({
          q: 'the blue vase of the',
          ...rest(must),
        });
      },
    );

    it('normalizes curly phrases in artwork provenance_text and exhibition_text filters', async () => {
      const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
      await service.searchArtworks(
        artworkParams({
          provenance_text: '“Paul Rosenberg, New York”',
          exhibition_text: '«Museum of Modern Art»',
        }),
        ctx,
      );
      expect(searchBodyOf(urlOfCall(fetch)).query).toEqual({
        bool: {
          filter: [
            { exists: { field: 'provenance_text' } },
            {
              simple_query_string: {
                fields: ['provenance_text'],
                query: '"Paul Rosenberg, New York"',
                default_operator: 'and',
              },
            },
            { exists: { field: 'exhibition_history' } },
            {
              simple_query_string: {
                fields: ['exhibition_history'],
                query: '"Museum of Modern Art"',
                default_operator: 'and',
              },
            },
          ],
        },
      });
    });

    it('handles nested quotes, trailing backslashes, inch marks, and empty curly pairs safely', async () => {
      const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
      await service.searchArtworks(artworkParams({ query: '"portrait of a “young” man"' }), ctx);
      await service.searchArtworks(artworkParams({ query: '“portrait of a "young" man”' }), ctx);
      await service.searchArtworks(artworkParams({ query: '“foo\\” the bar' }), ctx);
      await service.searchArtworks(artworkParams({ query: '6” x 8”' }), ctx);
      await service.searchArtworks(artworkParams({ query: '“   ” monet' }), ctx);
      expect(searchBodyOf(urlOfCall(fetch, 0))).toMatchObject({
        q: 'portrait of a “young” man',
        query: { bool: { must: [sqs('"portrait of a “young” man"')] } },
      });
      expect(searchBodyOf(urlOfCall(fetch, 1))).toMatchObject({
        q: 'portrait of a young man',
        query: { bool: { must: [sqs('"portrait of a  young  man"')] } },
      });
      expect(searchBodyOf(urlOfCall(fetch, 2))).toMatchObject({
        q: 'foo\\ the bar',
        query: { bool: { must: [sqs('"foo\\ " bar')] } },
      });
      expect(searchBodyOf(urlOfCall(fetch, 3))).toMatchObject({
        q: 'x',
        query: { bool: { must: [sqs('6” x 8”')] } },
      });
      expect(searchBodyOf(urlOfCall(fetch, 4))).toMatchObject({
        q: '“ ” monet',
        query: { bool: { must: [sqs('monet')] } },
      });
    });
  });
});

// --- GET query-string limit -------------------------------------------------------------

describe('AicService GET query-string limit', () => {
  const ctx = makeCtx();
  const SEARCH_URL = `${API_ORIGIN}/api/v1/artworks/search`;

  /**
   * Date-sorted artwork search params (no `q`, so every query letter adds exactly
   * one byte) whose GET query string is `bytes` long, measured on the service's own request.
   */
  async function paramsOfSize(bytes: number) {
    const probe = createTestService(scriptedFetch(emptyResponder));
    await probe.service.searchArtworks(artworkParams({ query: 'a', sort: 'date_asc' }), ctx);
    const base = queryStringBytes(urlOfCall(probe.fetch));
    return artworkParams({ query: 'a'.repeat(1 + bytes - base), sort: 'date_asc' });
  }

  /** The body a date-ascending artwork search for `query` sends. */
  const dateSortedBody = (query: string) => ({
    query: {
      bool: {
        must: [{ simple_query_string: { query, default_operator: 'and' } }],
        must_not: [
          { range: { date_start: { lt: -8000 } } },
          { range: { date_start: { gt: 2100 } } },
        ],
      },
    },
    sort: [{ date_start: { order: 'asc', missing: '_last' } }],
    page: 1,
    limit: 10,
    fields: expect.any(String),
    preference: SEARCH_PREFERENCE,
  });

  it('sends a search with exactly 2,048 bytes of query string as GET', async () => {
    const params = await paramsOfSize(GET_QUERY_LIMIT);
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    await service.searchArtworks(params, ctx);
    const sent = searchCallOf(fetch);
    expect(sent.method).toBe('GET');
    expect(queryStringBytes(sent.url)).toBe(GET_QUERY_LIMIT);
    expect(sent.init.body).toBeUndefined();
    expect(sent.headers).not.toHaveProperty('Content-Type');
    expect(sent.body).toEqual(dateSortedBody(params.query ?? ''));
  });

  it('posts a search with 2,049 bytes of query string to the bare path, its body the JSON a GET would carry', async () => {
    const params = await paramsOfSize(GET_QUERY_LIMIT + 1);
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    await service.searchArtworks(params, ctx);
    const sent = searchCallOf(fetch);
    expect(sent.method).toBe('POST');
    expect(sent.url).toBe(SEARCH_URL);
    expect(sent.headers).toEqual({
      Accept: 'application/json',
      'AIC-User-Agent': `art-institute-chicago-mcp-server/${TEST_VERSION} (${TEST_CONTACT})`,
      'Content-Type': 'application/json',
    });
    expect(sent.init.redirect).toBe('manual');
    expect(sent.body).toEqual(dateSortedBody(params.query ?? ''));
    const asGet = new URLSearchParams({ params: String(sent.init.body) }).toString();
    expect(asGet.length).toBe(GET_QUERY_LIMIT + 1);
  });

  it('answers a search the firewall would refuse as a GET', async () => {
    const aggregations = { department: { buckets: [], sum_other_doc_count: 0 } };
    const { service, fetch } = createTestService(
      scriptedFetch(
        behindFirewall(
          jsonResponder(
            searchEnvelope([artworkRecord(1)], 1, {
              aggregations: { ...aggregations, artist: aggregations.department },
            }),
          ),
        ),
      ),
    );
    const result = await service.searchArtworks(
      artworkParams({ query: 'portrait '.repeat(300), facets: ['department', 'artist'] }),
      ctx,
    );
    expect(result.artworks.map((artwork) => artwork.id)).toEqual([1]);
    expect(searchCallOf(fetch).method).toBe('POST');
  });

  it('serves a repeated over-limit search from one upstream request', async () => {
    const params = await paramsOfSize(GET_QUERY_LIMIT + 1);
    const { service, fetch } = createTestService(
      scriptedFetch(jsonResponder(searchEnvelope([artworkRecord(1)], 1))),
    );
    const first = await service.searchArtworks(params, ctx);
    const second = await service.searchArtworks(params, ctx);
    expect(second).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keys over-limit searches by their parameters, so different ones never share an entry', async () => {
    const params = await paramsOfSize(GET_QUERY_LIMIT + 10);
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    await service.searchArtworks(params, ctx);
    await service.searchArtworks({ ...params, query: `${params.query}b` }, ctx);
    await service.searchArtworks({ ...params, page: 2 }, ctx);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(searchCallOf(fetch, 1).body.query).not.toEqual(searchCallOf(fetch, 0).body.query);
    expect(searchCallOf(fetch, 2).body.page).toBe(2);
  });

  it('still fails markup in a posted search as request_blocked, without retrying', async () => {
    const { service, fetch } = createTestService(scriptedFetch(behindFirewall(emptyResponder)));
    const error = await rejection(
      service.searchArtworks(
        artworkParams({ query: `${'portrait '.repeat(300)}<script>alert(1)</script>` }),
        ctx,
      ),
    );
    expect(error.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(error.data).toMatchObject({ reason: 'request_blocked', retryable: false, status: 403 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(searchCallOf(fetch).method).toBe('POST');
  });

  it('posts an over-limit aggregation through the same rule', async () => {
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    await service.aggregate(
      'department_title.keyword',
      { include: `.*${'[aA]'.repeat(600)}.*`, public_domain_only: false },
      ctx,
    );
    const sent = searchCallOf(fetch);
    expect(sent.method).toBe('POST');
    expect(sent.body).toMatchObject({ limit: 0, aggs: { v: { terms: { size: 10000 } } } });
  });

  it('keeps the listing-by-ids routes on GET', async () => {
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(envelope([]))));
    await service.getArtworks([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], ['description', 'provenance'], ctx);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(init?.method).toBeUndefined();
    expect(queryParam(url ?? '', 'ids')).toBe('1,2,3,4,5,6,7,8,9,10');
  });

  it('never posts a listing-by-ids request: past the limit it splits into GETs that each fit', async () => {
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(envelope([]))));
    const ids = Array.from({ length: 300 }, (_, index) => 1_000_000 + index);
    const result = await service.getAgents(ids, ctx);
    expect(fetch.mock.calls.length).toBeGreaterThan(1);
    for (const [url, init] of fetch.mock.calls) {
      expect(queryStringBytes(url)).toBeLessThanOrEqual(GET_QUERY_LIMIT);
      expect(init.method).toBeUndefined();
      expect(init.body).toBeUndefined();
    }
    expect(fetch.mock.calls.flatMap(([url]) => idsOf(url))).toEqual(ids);
    expect(result.missing_ids).toEqual(ids);
  });

  describe('shard preference across GET, POST, split POST, aggregation, and cache keys', () => {
    it('uses a short constant preference without a leading underscore', () => {
      expect(SEARCH_PREFERENCE).toBe('aic');
      expect(SEARCH_PREFERENCE.startsWith('_')).toBe(false);
    });

    it('sends preference on GET, POST, and limit: 0 aggregations', async () => {
      const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
      await service.searchArtworks(artworkParams({ query: 'water' }), ctx);
      await service.searchArtworks(
        artworkParams({ query: 'water lilies '.repeat(200).trim() }),
        ctx,
      );
      await service.aggregate('department_title.keyword', { public_domain_only: false }, ctx);
      expect(searchCallOf(fetch, 0)).toMatchObject({
        method: 'GET',
        body: { preference: SEARCH_PREFERENCE },
      });
      expect(searchCallOf(fetch, 1)).toMatchObject({
        method: 'POST',
        body: { preference: SEARCH_PREFERENCE },
      });
      expect(searchCallOf(fetch, 2)).toMatchObject({
        method: 'GET',
        body: { limit: 0, preference: SEARCH_PREFERENCE },
      });
    });

    it('places preference in URL params rather than post.body on split /artworks/search POST', async () => {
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
      ] as const;
      const aggregations = Object.fromEntries(
        facets.map((name) => [name, { buckets: [], sum_other_doc_count: 0 }]),
      );
      const { service, fetch } = createTestService(
        scriptedFetch(behindFirewall(jsonResponder(searchEnvelope([], 0, { aggregations })))),
      );
      await service.searchArtworks(
        artworkParams({
          department: 'Ä'.repeat(120),
          artwork_type: 'Ä'.repeat(120),
          style: 'Ä'.repeat(120),
          subject: '水'.repeat(120),
          classification: '水'.repeat(120),
          material: '水'.repeat(120),
          technique: '水'.repeat(120),
          theme: '水'.repeat(120),
          place_of_origin: '水'.repeat(120),
          gallery: '水'.repeat(120),
          artist: `水 and ${'水'.repeat(114)}`,
          query: '水'.repeat(200),
          facets: [...facets],
          page: 84,
          limit: 12,
        }),
        ctx,
      );
      const sent = searchCallOf(fetch);
      expect(sent.method).toBe('POST');
      expect(Buffer.byteLength(String(sent.init.body))).toBeLessThan(POST_BODY_LIMIT);
      expect(queryStringBytes(sent.url)).toBeLessThanOrEqual(GET_QUERY_LIMIT);
      expect(sent.body).not.toHaveProperty('preference');
      expect(Object.keys(sent.body).sort()).toEqual(['q', 'query']);
      expect(searchBodyOf(sent.url)).toMatchObject({
        from: 996,
        limit: 4,
        fields: expect.stringContaining(',dimensions,'),
        preference: SEARCH_PREFERENCE,
      });
    });

    it('keeps split-POST URL options within 2,048 bytes with all 11 facets, sort, preference, and dimensions', async () => {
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
      ] as const;
      const aggregations = Object.fromEntries(
        facets.map((name) => [name, { buckets: [], sum_other_doc_count: 0 }]),
      );
      const { service, fetch } = createTestService(
        scriptedFetch(behindFirewall(jsonResponder(searchEnvelope([], 0, { aggregations })))),
      );
      await service.searchArtworks(
        artworkParams({
          department: 'Ä'.repeat(120),
          artwork_type: 'Ä'.repeat(120),
          style: 'Ä'.repeat(120),
          subject: '水'.repeat(120),
          classification: '水'.repeat(120),
          material: '水'.repeat(120),
          technique: '水'.repeat(120),
          theme: '水'.repeat(120),
          place_of_origin: '水'.repeat(120),
          gallery: '水'.repeat(120),
          artist: `水 and ${'水'.repeat(114)}`,
          height_from: 100,
          height_to: 300,
          width_from: 100,
          width_to: 500,
          query: '水'.repeat(200),
          facets: [...facets],
          sort: 'acquired_desc',
          page: 84,
          limit: 12,
        }),
        ctx,
      );
      const sent = searchCallOf(fetch);
      expect(sent.method).toBe('POST');
      expect(Buffer.byteLength(String(sent.init.body))).toBeLessThan(POST_BODY_LIMIT);
      expect(queryStringBytes(sent.url)).toBeLessThanOrEqual(GET_QUERY_LIMIT);
      expect(searchBodyOf(sent.url)).toMatchObject({
        from: 996,
        limit: 4,
        fields: expect.stringContaining(',dimensions,'),
        preference: SEARCH_PREFERENCE,
      });
    });

    it('includes preference in the search cache key and preserves an explicit caller preference', async () => {
      const fetch = scriptedFetch(emptyResponder);
      const client = new AicClient({
        contact: TEST_CONTACT,
        version: TEST_VERSION,
        fetch,
        pacer: createPacer({ name: 'aic-test-pref-cache' }),
        retry: { baseDelayMs: 0 },
      });
      try {
        await client.search(
          '/sections/search',
          { page: 1, limit: 10 },
          PagedSearchSchema,
          TTL_MS.search,
          ctx,
        );
        await client.search(
          '/sections/search',
          { page: 1, limit: 10, preference: SEARCH_PREFERENCE },
          PagedSearchSchema,
          TTL_MS.search,
          ctx,
        );
        await client.search(
          '/sections/search',
          { page: 1, limit: 10, preference: 'alt' },
          PagedSearchSchema,
          TTL_MS.search,
          ctx,
        );
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(searchCallOf(fetch, 0).body.preference).toBe(SEARCH_PREFERENCE);
        expect(searchCallOf(fetch, 1).body.preference).toBe('alt');
      } finally {
        client.dispose();
      }
    });
  });
});

// --- Listing by ids under the GET limit ------------------------------------------------------

describe('AicService listing by ids under the GET limit', () => {
  const ctx = makeCtx();
  const ALL_SECTIONS = [
    'description',
    'provenance',
    'exhibition_history',
    'publication_history',
    'catalogue',
  ] as const;
  const idsSent = (fetch: ReturnType<typeof scriptedFetch>) =>
    fetch.mock.calls.map(([url]) => idsOf(url));

  /**
   * `count` distinct ids whose `ids=` query with every section
   * comes to exactly `bytes`, measured against the service's own one-id request.
   */
  async function idsOfQueryBytes(count: number, bytes: number): Promise<number[]> {
    const probe = createTestService(scriptedFetch(jsonResponder(envelope([]))));
    await probe.service.getArtworks([1], ALL_SECTIONS, ctx);
    const fixed = queryStringBytes(urlOfCall(probe.fetch)) - 1;
    const digits = bytes - fixed - 3 * (count - 1);
    const width = Math.floor(digits / count);
    return Array.from(
      { length: count },
      (_, i) => 10 ** (i < digits % count ? width : width - 1) + i,
    );
  }

  it('fetches 100 eleven-digit ids with every section in GETs that fit, all reported missing', async () => {
    const ids = idsOfWidth(11);
    const { service, fetch } = createTestService(
      scriptedFetch(behindFirewall(jsonResponder(envelope([])))),
    );
    const result = await service.getArtworks(ids, ALL_SECTIONS, ctx);
    expect(result.entries).toEqual([]);
    expect(result.missing_ids).toEqual(ids);
    for (const [url, init] of fetch.mock.calls) {
      expect(new URL(url).pathname).toBe('/api/v1/artworks');
      expect(queryStringBytes(url)).toBeLessThanOrEqual(GET_QUERY_LIMIT);
      expect(init.method).toBeUndefined();
    }
    expect(idsSent(fetch).flat()).toEqual(ids);
  });

  it('sends 100 six-digit ids with every section as one GET', async () => {
    const ids = idsOfWidth(6);
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(envelope([]))));
    await service.getArtworks(ids, ALL_SECTIONS, ctx);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(queryStringBytes(urlOfCall(fetch))).toBe(1_556);
    expect(idsSent(fetch)).toEqual([ids]);
  });

  const DEFAULT = ['description', 'provenance'] as const;

  it.each([
    [4, 'the default sections', [100], DEFAULT],
    [6, 'the default sections', [100], DEFAULT],
    [11, 'the default sections', [100], DEFAULT],
    [10, 'every section', [100], ALL_SECTIONS],
    [11, 'every section', [99, 1], ALL_SECTIONS],
    [16, 'every section', [73, 27], ALL_SECTIONS],
  ])('sends 100 %i-digit ids with %s as GETs of %j ids', async (digits, _name, sizes, sections) => {
    const ids = idsOfWidth(digits);
    const { service, fetch } = createTestService(
      scriptedFetch(behindFirewall(jsonResponder(envelope([])))),
    );
    await service.getArtworks(ids, sections, ctx);
    expect(idsSent(fetch).map((chunk) => chunk.length)).toEqual(sizes);
    expect(idsSent(fetch).flat()).toEqual(ids);
  });

  it.each([
    [GET_QUERY_LIMIT, [100]],
    [GET_QUERY_LIMIT + 1, [99, 1]],
  ])('sends 100 ids making %i bytes as GETs of %j ids', async (bytes, sizes) => {
    const ids = await idsOfQueryBytes(100, bytes);
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(envelope([]))));
    await service.getArtworks(ids, ALL_SECTIONS, ctx);
    expect(idsSent(fetch).map((chunk) => chunk.length)).toEqual(sizes);
    expect(idsSent(fetch).flat()).toEqual(ids);
    if (sizes.length === 1) expect(queryStringBytes(urlOfCall(fetch))).toBe(GET_QUERY_LIMIT);
  });

  it('fills a GET to exactly 2,048 bytes before the next id starts another', async () => {
    const full = await idsOfQueryBytes(99, GET_QUERY_LIMIT);
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(envelope([]))));
    await service.getArtworks([...full, 7], ALL_SECTIONS, ctx);
    expect(idsSent(fetch)).toEqual([full, [7]]);
    expect(queryStringBytes(urlOfCall(fetch, 0))).toBe(GET_QUERY_LIMIT);
  });

  it('merges the GETs in request order, placing records from the second after the first', async () => {
    const ids = idsOfWidth(16);
    const { service, fetch } = createTestService(
      scriptedFetch(byIdsResponder((id) => (id % 2 === 0 ? artworkRecord(id) : undefined))),
    );
    const result = await service.getArtworks(ids, ALL_SECTIONS, ctx);
    const [first = [], second = []] = idsSent(fetch);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect([...first, ...second]).toEqual(ids);
    expect(result.entries.map((entry) => entry.detail.id)).toEqual(
      ids.filter((id) => id % 2 === 0),
    );
    expect(result.entries.at(-1)?.detail.id).toBe(second.at(-1));
    expect(result.missing_ids).toEqual(ids.filter((id) => id % 2 === 1));
    expect(result.license_text).toBe(ARTWORK_LICENSE);
  });

  it('fails the call when the second GET is blocked, without retrying it', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(
        jsonResponder(envelope([])),
        textResponder(EDGE_BLOCK_HTML, 403, { 'content-type': 'text/html' }),
      ),
    );
    const error = await rejection(service.getArtworks(idsOfWidth(16), ALL_SECTIONS, ctx));
    expect(error.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(error.data).toMatchObject({ reason: 'request_blocked', retryable: false });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('gives the second GET only what remains of the one deadline', async () => {
    vi.useFakeTimers();
    const slowFirst: Responder = (url, init) =>
      new Promise((resolve) => {
        setTimeout(() => resolve(jsonResponder(envelope([]))(url, init)), 3_000);
      });
    const { service, fetch } = createTestService(scriptedFetch(slowFirst, hangingResponder), {
      retry: { baseDelayMs: 0, deadlineMs: 5_000 },
    });
    let settled = false;
    const pending = rejection(service.getArtworks(idsOfWidth(16), ALL_SECTIONS, ctx)).finally(
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await pending;
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({ reason: 'retry_deadline_exceeded', deadlineMs: 2_000 });
  });

  it('serves a repeated split listing from the cache', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(byIdsResponder((id) => artworkRecord(id))),
    );
    const first = await service.getArtworks(idsOfWidth(16), ALL_SECTIONS, ctx);
    const second = await service.getArtworks(idsOfWidth(16), ALL_SECTIONS, ctx);
    expect(second).toEqual(first);
    expect(first.entries).toHaveLength(100);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

// --- Both request methods through one boundary ---------------------------------------------

describe.each([
  ['GET', 'water'],
  ['POST', 'water lilies '.repeat(200).trim()],
] as const)('AicService request boundary over %s', (method, query) => {
  const search = (service: ReturnType<typeof createTestService>['service'], ctx = makeCtx()) =>
    service.searchArtworks(artworkParams({ query }), ctx);
  const methodsOf = (fetch: ReturnType<typeof scriptedFetch>) =>
    fetch.mock.calls.map((_call, index) => searchCallOf(fetch, index).method);

  it(`sends the search as ${method} with the courtesy headers, never following a redirect`, async () => {
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    await search(service);
    const sent = searchCallOf(fetch);
    expect(sent.method).toBe(method);
    expect(sent.headers['AIC-User-Agent']).toBe(
      `art-institute-chicago-mcp-server/${TEST_VERSION} (${TEST_CONTACT})`,
    );
    expect(sent.headers.Accept).toBe('application/json');
    expect(sent.init.redirect).toBe('manual');
    expect(sent.init.signal).toBeInstanceOf(AbortSignal);
    expect(sent.body).toMatchObject({ q: query });
  });

  it('maps an edge block page to request_blocked without retrying', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(textResponder(EDGE_BLOCK_HTML, 403, { 'content-type': 'text/html' })),
    );
    const error = await rejection(search(service));
    expect(error.data).toMatchObject({ reason: 'request_blocked', retryable: false });
    expect(methodsOf(fetch)).toEqual([method]);
  });

  it('maps the API window refusal to page_beyond_window', async () => {
    const { service } = createTestService(
      scriptedFetch(jsonResponder(API_INVALID_RESULTS_BODY, 403)),
    );
    const error = await rejection(search(service));
    expect(error.data).toMatchObject({ reason: 'page_beyond_window' });
  });

  it('maps the search backend 400 to upstream_rejected_query without retrying', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(textResponder(ES_BAD_REQUEST_TEXT, 400)),
    );
    const error = await rejection(search(service));
    expect(error.data).toMatchObject({ reason: 'upstream_rejected_query', status: 400 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('retries a 429 up to the attempt budget, re-sending the same request each time', async () => {
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder({}, 429)));
    const error = await rejection(search(service));
    expect(error.data).toMatchObject({ reason: 'rate_limited', status: 429 });
    expect(methodsOf(fetch)).toEqual([method, method, method]);
    const first = searchCallOf(fetch, 0);
    for (const index of [1, 2]) {
      const again = searchCallOf(fetch, index);
      expect(again.url).toBe(first.url);
      expect(again.init.body).toBe(first.init.body);
    }
  });

  it('recovers from 5xx answers on later attempts', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(
        jsonResponder({}, 503),
        jsonResponder({}, 500),
        jsonResponder(searchEnvelope([artworkRecord(1)], 1)),
      ),
    );
    await expect(search(service)).resolves.toMatchObject({ total: 1 });
    expect(methodsOf(fetch)).toEqual([method, method, method]);
  });

  it('maps a network failure to ServiceUnavailable after three attempts', async () => {
    const { service, fetch } = createTestService(scriptedFetch(networkErrorResponder()));
    const error = await rejection(search(service));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('stops reading the body once it passes the 5 MiB ceiling', async () => {
    const chunk = new Uint8Array(MIB).fill(0x78);
    const body = streamingBody(Array.from({ length: 20 }, () => chunk));
    const { service } = createTestService(scriptedFetch(body.responder), {
      retry: { baseDelayMs: 0, maxRetries: 0 },
    });
    const error = await rejection(search(service));
    expect(error.message).toContain('unreadable response');
    expect(body.cancelled()).toBe(true);
    expect(body.pulled()).toBeLessThan(10);
  });

  it('fails with a retry-deadline Timeout when the request outlasts the total deadline', async () => {
    const { service, fetch } = createTestService(scriptedFetch(hangingResponder), {
      retry: { baseDelayMs: 0, deadlineMs: 60 },
    });
    const error = await rejection(search(service));
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({ reason: 'retry_deadline_exceeded' });
    expect(methodsOf(fetch)).toEqual([method]);
  });

  it('rethrows a caller cancellation instead of returning a result', async () => {
    const controller = new AbortController();
    const { service, fetch } = createTestService(scriptedFetch(hangingResponder, emptyResponder));
    const pending = rejectionOf(search(service, createMockContext({ signal: controller.signal })));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    controller.abort(new DOMException('cancelled by caller', 'AbortError'));
    const error = await pending;
    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).message).toBe('cancelled by caller');
    expect(methodsOf(fetch)).toEqual([method]);
  });

  it('paces every attempt', async () => {
    const inner = createPacer({ name: `aic-test-${method}` });
    let runs = 0;
    const pacer: Pacer = {
      get cooldown() {
        return inner.cooldown;
      },
      dispose: () => inner.dispose(),
      [Symbol.dispose]: () => inner.dispose(),
      run: (task, options) => {
        runs += 1;
        return inner.run(task, options);
      },
    };
    const { service, fetch } = createTestService(
      scriptedFetch(jsonResponder({}, 503), emptyResponder),
      { pacer },
    );
    await search(service);
    expect(runs).toBe(2);
    expect(methodsOf(fetch)).toEqual([method, method]);
    inner.dispose();
  });

  it('serves a repeated search from the cache without pacing or fetching again', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(jsonResponder(searchEnvelope([artworkRecord(1)], 1))),
    );
    const first = await search(service);
    await expect(search(service)).resolves.toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

// --- Retry, deadline, cancellation -----------------------------------------------

describe('AicService deadline and cancellation', () => {
  it('fails with a retry-deadline Timeout when a request outlasts the total deadline', async () => {
    const { service, fetch } = createTestService(scriptedFetch(hangingResponder), {
      retry: { baseDelayMs: 0, deadlineMs: 60 },
    });
    const error = await rejection(service.searchArtworks(artworkParams(), makeCtx()));
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({ reason: 'retry_deadline_exceeded', deadlineMs: 60 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('times out one attempt after 10 seconds when more of the deadline remains', async () => {
    vi.useFakeTimers();
    const { service, fetch } = createTestService(scriptedFetch(hangingResponder), {
      retry: { baseDelayMs: 0, deadlineMs: 60_000, maxRetries: 0 },
    });
    const pending = rejection(service.searchArtworks(artworkParams(), makeCtx()));
    await vi.advanceTimersByTimeAsync(10_000);
    const error = await pending;
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({ timeoutMs: 10_000 });
    expect(error.data?.reason).not.toBe('retry_deadline_exceeded');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('clips the attempt timeout to what remains of the deadline', async () => {
    vi.useFakeTimers();
    const { service } = createTestService(scriptedFetch(hangingResponder), {
      retry: { baseDelayMs: 0, deadlineMs: 5_000, maxRetries: 0 },
    });
    const pending = rejection(service.searchArtworks(artworkParams(), makeCtx()));
    await vi.advanceTimersByTimeAsync(5_000);
    const error = await pending;
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
  });

  it('rethrows a caller cancellation without retrying', async () => {
    const controller = new AbortController();
    const { service, fetch } = createTestService(scriptedFetch(hangingResponder));
    const ctx = createMockContext({ signal: controller.signal });
    const pending = rejectionOf(service.searchArtworks(artworkParams(), ctx));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    controller.abort(new DOMException('cancelled by caller', 'AbortError'));
    const error = await pending;
    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).message).toBe('cancelled by caller');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not call fetch when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    const ctx = createMockContext({ signal: controller.signal });
    const error = await rejectionOf(service.searchArtworks(artworkParams(), ctx));
    expect((error as Error).name).toBe('AbortError');
    expect(fetch).not.toHaveBeenCalled();
  });
});

// --- Concurrent identical requests -----------------------------------------------------

describe('AicService concurrent identical requests', () => {
  type Service = TestService['service'];
  type Ctx = ReturnType<typeof makeCtx>;
  const search = (service: Service, ctx: Ctx = makeCtx()) =>
    service.searchArtworks(artworkParams({ query: 'water' }), ctx);
  const vocabulary = (service: Service, ctx: Ctx = makeCtx()) =>
    service.aggregate('subject_titles.keyword', { public_domain_only: false }, ctx);
  const cancellable = (signal: AbortSignal) => createMockContext({ signal });

  /** Holds every response until `open()`; a held request rejects with its signal's reason on abort. */
  function gate() {
    const { promise: opened, resolve: open } = Promise.withResolvers<void>();
    const hold =
      (inner: Responder): Responder =>
      (url, init) =>
        new Promise<Response>((resolve, reject) => {
          const signal = init.signal;
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          opened.then(() => inner(url, init)).then(resolve, reject);
        });
    return { hold, open: () => open() };
  }

  /** Wraps `inner`, recording the signal each run is handed: one run per attempt. */
  function recordingPacer(inner: Pacer): { pacer: Pacer; runs: (AbortSignal | undefined)[] } {
    const runs: (AbortSignal | undefined)[] = [];
    const pacer: Pacer = {
      get cooldown() {
        return inner.cooldown;
      },
      dispose: () => inner.dispose(),
      [Symbol.dispose]: () => inner.dispose(),
      run: (task, options) => {
        runs.push(options?.signal);
        return inner.run(task, options);
      },
    };
    return { pacer, runs };
  }

  /** Runs `work`, returning every unhandled rejection reported while it ran. */
  async function unhandledDuring(work: () => Promise<void>): Promise<unknown[]> {
    const seen: unknown[] = [];
    const record = (reason: unknown) => seen.push(reason);
    process.on('unhandledRejection', record);
    try {
      await work();
      // Node reports an unhandled rejection after the microtask queue drains.
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', record);
    }
    return seen;
  }

  const ROUTES: [string, (s: Service, ctx: Ctx) => Promise<unknown>][] = [
    ['a vocabulary', (s, ctx) => vocabulary(s, ctx)],
    ['an artworks search', (s, ctx) => search(s, ctx)],
    [
      'an artworks search sent as POST',
      (s, ctx) =>
        s.searchArtworks(artworkParams({ query: 'water lilies '.repeat(200).trim() }), ctx),
    ],
    ['artworks by id', (s, ctx) => s.getArtworks([1, 2], [], ctx)],
    ['agents by id', (s, ctx) => s.getAgents([1, 2], ctx)],
    [
      'an agents search',
      (s, ctx) => s.searchAgents({ artists_only: true, limit: 10, page: 1, query: 'monet' }, ctx),
    ],
    ['the artist counts', (s, ctx) => s.artistWorkStats([1, 2], ctx)],
    [
      'an exhibitions search',
      (s, ctx) => s.searchExhibitions({ limit: 10, page: 1, sort: 'start_desc', when: 'any' }, ctx),
    ],
    [
      'an audio-guide search',
      (s, ctx) => s.searchMobileSounds({ limit: 2, page: 1, query: 'monet' }, ctx),
    ],
    ['linked sound recordings', (s, ctx) => s.getSounds([soundUuid(1)], ctx)],
    ['linked publication sections', (s, ctx) => s.getSections([1], ctx)],
    ['linked text documents', (s, ctx) => s.getTexts([textUuid(1)], ctx)],
  ];

  it.each(ROUTES)(
    'sends two concurrent cold calls for %s as one request, then serves the next from cache',
    async (_route, call) => {
      const held = gate();
      const { service, fetch } = createTestService(scriptedFetch(held.hold(emptyResponder)));
      const both = Promise.all([call(service, makeCtx()), call(service, makeCtx())]);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      held.open();
      const [first, second] = await both;
      expect(second).toEqual(first);
      expect(fetch).toHaveBeenCalledTimes(1);
      await expect(call(service, makeCtx())).resolves.toEqual(first);
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('shares each chunk of a split id listing between two identical calls', async () => {
    const held = gate();
    const { service, fetch } = createTestService(
      scriptedFetch(held.hold(byIdsResponder((id) => artworkRecord(id)))),
    );
    const ids = idsOfWidth(16);
    const both = Promise.all([
      service.getArtworks(ids, [], makeCtx()),
      service.getArtworks(ids, [], makeCtx()),
    ]);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    held.open();
    const [first, second] = await both;
    expect(second).toEqual(first);
    expect(first.entries).toHaveLength(100);
    const urls = fetch.mock.calls.map(([url]) => url);
    expect(urls).toHaveLength(2);
    expect(new Set(urls).size).toBe(2);
  });

  it('serves 25 concurrent identical callers with one request at the default rate', async () => {
    const held = gate();
    const { service, fetch } = createTestService(
      scriptedFetch(held.hold(jsonResponder(searchEnvelope([artworkRecord(1)], 1)))),
      { productionPacer: true },
    );
    try {
      const calls = Array.from({ length: 25 }, () => search(service));
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      held.open();
      const [first, ...rest] = await Promise.all(calls);
      if (!first) throw new Error('Expected 25 results');
      expect(fetch).toHaveBeenCalledTimes(1);
      first.artworks.length = 0;
      expect(rest).toHaveLength(24);
      for (const result of rest) expect(result.artworks.map((artwork) => artwork.id)).toEqual([1]);
    } finally {
      service.dispose();
    }
  });

  it('paces each attempt of the shared request once, however many callers wait on it', async () => {
    const inner = createPacer({ name: 'aic-test-shared-attempts' });
    const { pacer, runs } = recordingPacer(inner);
    const { service, fetch } = createTestService(
      scriptedFetch(jsonResponder({}, 503), emptyResponder),
      { pacer },
    );
    const results = await Promise.all([search(service), search(service), search(service)]);
    expect(results.map((result) => result.total)).toEqual([0, 0, 0]);
    expect(runs).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    inner.dispose();
  });

  it.each([
    ['the caller that started it', 0],
    ['a caller that joined it', 1],
  ])(
    'ends only the wait of %s on cancellation, with its own reason, while the other gets the result',
    async (_who, cancelledIndex) => {
      const held = gate();
      const { service, fetch } = createTestService(
        scriptedFetch(held.hold(jsonResponder(searchEnvelope([artworkRecord(1)], 1)))),
      );
      const controller = new AbortController();
      const ctxOf = (index: number) =>
        index === cancelledIndex ? cancellable(controller.signal) : makeCtx();
      const first = search(service, ctxOf(0));
      const second = search(service, ctxOf(1));
      const cancelled = rejectionOf(cancelledIndex === 0 ? first : second);
      const kept = cancelledIndex === 0 ? second : first;
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      const reason = new DOMException('cancelled by caller', 'AbortError');
      controller.abort(reason);
      expect(await cancelled).toBe(reason);
      expect(fetch.mock.calls[0]?.[1].signal?.aborted).toBe(false);
      held.open();
      await expect(kept).resolves.toMatchObject({ total: 1 });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('aborts the shared request when its last caller leaves, and the next call starts afresh', async () => {
    const { service, fetch } = createTestService(scriptedFetch(hangingResponder, emptyResponder));
    const unhandled = await unhandledDuring(async () => {
      const starter = new AbortController();
      const joiner = new AbortController();
      const started = rejectionOf(vocabulary(service, cancellable(starter.signal)));
      const joined = rejectionOf(vocabulary(service, cancellable(joiner.signal)));
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      const shared = fetch.mock.calls[0]?.[1].signal;
      const reason = new DOMException('cancelled by caller', 'AbortError');
      starter.abort(reason);
      expect(await started).toBe(reason);
      expect(shared?.aborted).toBe(false);
      // The SDK aborts with the reason text of the client's cancelled notification, which is no Error.
      joiner.abort('user cancelled');
      expect(await joined).toBe('user cancelled');
      expect(shared?.aborted).toBe(true);
      await expect(vocabulary(service)).resolves.toMatchObject({ buckets: [] });
    });
    expect(unhandled).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer request for a URL open to joiners when an aborted one for it settles after', async () => {
    const held = gate();
    const { service, fetch } = createTestService(
      scriptedFetch(hangingResponder, held.hold(emptyResponder)),
    );
    const leaving = new AbortController();
    const aborted = rejectionOf(vocabulary(service, cancellable(leaving.signal)));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    leaving.abort('gone');
    // Started before the aborted request has settled.
    const newer = vocabulary(service);
    expect(await aborted).toBe('gone');
    await new Promise((resolve) => setImmediate(resolve));
    const joined = vocabulary(service);
    held.open();
    const [first, second] = await Promise.all([newer, joined]);
    expect(second).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('gives up the queued pacer slot when every caller leaves before the request starts', async () => {
    vi.useFakeTimers();
    const inner = createPacer({ name: 'aic-test-shared-queue', minStartGapMs: 10_000 });
    const { pacer, runs } = recordingPacer(inner);
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder), { pacer });
    await service.searchArtworks(artworkParams({ query: 'one' }), makeCtx());
    const starter = new AbortController();
    const joiner = new AbortController();
    const started = rejectionOf(search(service, cancellable(starter.signal)));
    const joined = rejectionOf(search(service, cancellable(joiner.signal)));
    expect(runs).toHaveLength(2);
    starter.abort();
    expect(runs[1]?.aborted).toBe(false);
    joiner.abort();
    expect(runs[1]?.aborted).toBe(true);
    expect((await started) as Error).toMatchObject({ name: 'AbortError' });
    expect((await joined) as Error).toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    inner.dispose();
  });

  it('lets a caller whose signal is already aborted neither start nor join a request', async () => {
    const { service, fetch } = createTestService(scriptedFetch(hangingResponder));
    const live = new AbortController();
    const pending = rejectionOf(vocabulary(service, cancellable(live.signal)));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    const gone = new AbortController();
    gone.abort('already gone');
    expect(await rejectionOf(vocabulary(service, cancellable(gone.signal)))).toBe('already gone');
    live.abort('done');
    expect(await pending).toBe('done');
    expect(fetch.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rethrows a cancellation that lands while its request is still starting, and aborts the request', async () => {
    const controller = new AbortController();
    const reason = new DOMException('cancelled by caller', 'AbortError');
    const { service, fetch } = createTestService(
      scriptedFetch((url, init) => {
        controller.abort(reason);
        return hangingResponder(url, init);
      }),
    );
    expect(await rejectionOf(vocabulary(service, cancellable(controller.signal)))).toBe(reason);
    expect(fetch.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("holds a later chunk that joins another call's fresh request to what remains of its own deadline", async () => {
    const ids = idsOfWidth(16);
    const probe = createTestService(scriptedFetch(jsonResponder(envelope([]))));
    await probe.service.getArtworks(ids, [], makeCtx());
    const laterChunk = idsOf(urlOfCall(probe.fetch, 1));
    vi.useFakeTimers();
    const slowFirst: Responder = (url, init) =>
      new Promise((resolve) => {
        setTimeout(() => resolve(jsonResponder(envelope([]))(url, init)), 3_000);
      });
    const { service, fetch } = createTestService(scriptedFetch(slowFirst, hangingResponder), {
      retry: { baseDelayMs: 0, deadlineMs: 5_000 },
    });
    let listingSettled = false;
    const listing = rejection(service.getArtworks(ids, [], makeCtx())).finally(() => {
      listingSettled = true;
    });
    await vi.advanceTimersByTimeAsync(2_000);
    let chunkSettled = false;
    const chunk = rejection(service.getArtworks(laterChunk, [], makeCtx())).finally(() => {
      chunkSettled = true;
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(listingSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await listing;
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({ reason: 'retry_deadline_exceeded', deadlineMs: 2_000 });
    expect(error.message).not.toMatch(/join|another|shar/i);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(urlOfCall(fetch, 1)).toBe(urlOfCall(probe.fetch, 1));
    expect(chunkSettled).toBe(false);
    expect(fetch.mock.calls[1]?.[1].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(chunkSettled).toBe(true);
    expect((await chunk).data).toMatchObject({
      reason: 'retry_deadline_exceeded',
      deadlineMs: 5_000,
    });
  });

  it("gives a caller whose deadline outlasts the shared request's that request's own failure", async () => {
    vi.useFakeTimers();
    const { service, fetch } = createTestService(scriptedFetch(hangingResponder), {
      retry: { baseDelayMs: 0, deadlineMs: 5_000 },
    });
    const settled: string[] = [];
    const first = rejection(search(service)).finally(() => settled.push('first'));
    await vi.advanceTimersByTimeAsync(1_000);
    const second = rejection(search(service)).finally(() => settled.push('second'));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(settled.sort()).toEqual(['first', 'second']);
    const error = await first;
    expect(await second).toBe(error);
    expect(error.data).toMatchObject({ reason: 'retry_deadline_exceeded', deadlineMs: 5_000 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('hands every caller the one Timeout of a shared request that outlasts its deadline, then fetches again', async () => {
    const { service, fetch } = createTestService(scriptedFetch(hangingResponder, emptyResponder), {
      retry: { baseDelayMs: 0, deadlineMs: 60 },
    });
    const errors = await Promise.all(Array.from({ length: 5 }, () => rejection(search(service))));
    for (const error of errors) expect(error).toBe(errors[0]);
    expect(errors[0]).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', deadlineMs: 60 },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(search(service)).resolves.toMatchObject({ total: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each<[string, Responder, number, { code: JsonRpcErrorCode; data?: Record<string, unknown> }]>([
    [
      'a 429 whose Retry-After outlasts the retry cap',
      jsonResponder({}, 429, { 'retry-after': '30' }),
      1,
      { code: JsonRpcErrorCode.RateLimited, data: { reason: 'rate_limited', status: 429 } },
    ],
    [
      'a firewall block',
      textResponder(EDGE_BLOCK_HTML, 403, { 'content-type': 'text/html' }),
      1,
      { code: JsonRpcErrorCode.Forbidden, data: { reason: 'request_blocked' } },
    ],
    [
      'a search backend rejection',
      textResponder(ES_BAD_REQUEST_TEXT, 400),
      1,
      { code: JsonRpcErrorCode.InternalError, data: { reason: 'upstream_rejected_query' } },
    ],
    [
      'a network failure on every attempt',
      networkErrorResponder(),
      3,
      { code: JsonRpcErrorCode.ServiceUnavailable },
    ],
  ])(
    'hands every caller the one classified failure of %s, caches nothing, and fetches again next time',
    async (_failure, failing, attempts, expected) => {
      const { service, fetch } = createTestService(
        scriptedFetch(...Array.from({ length: attempts }, () => failing), emptyResponder),
      );
      const errors = await Promise.all(Array.from({ length: 5 }, () => rejection(search(service))));
      for (const error of errors) expect(error).toBe(errors[0]);
      expect(errors[0]).toMatchObject(expected);
      expect(fetch).toHaveBeenCalledTimes(attempts);
      await expect(search(service)).resolves.toMatchObject({ total: 0 });
      expect(fetch).toHaveBeenCalledTimes(attempts + 1);
    },
  );

  it('hands every caller one rate_limited error when the shared request is shed, and queues afresh next time', async () => {
    const inner = createPacer({ name: 'aic-test-shared-shed' });
    let runs = 0;
    const pacer: Pacer = {
      get cooldown() {
        return inner.cooldown;
      },
      dispose: () => inner.dispose(),
      [Symbol.dispose]: () => inner.dispose(),
      run: (task, options) => {
        runs += 1;
        if (runs > 1) return inner.run(task, options);
        return Promise.reject(
          rateLimited('queue shed', {
            reason: 'pacer_shed',
            shedKind: 'wait_projected',
            retryAfter: 12,
          }),
        );
      },
    };
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder), { pacer });
    const errors = await Promise.all(Array.from({ length: 3 }, () => rejection(search(service))));
    for (const error of errors) expect(error).toBe(errors[0]);
    expect(errors[0]?.data).toMatchObject({ reason: 'rate_limited', retryAfter: 12 });
    expect(runs).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
    await expect(search(service)).resolves.toMatchObject({ total: 0 });
    expect(runs).toBe(2);
    inner.dispose();
  });

  it("keeps each caller's result independent of what another caller does to its own", async () => {
    const { service } = createTestService(
      scriptedFetch(jsonResponder(searchEnvelope([artworkRecord(1)], 1))),
    );
    const [first, second] = await Promise.all([search(service), search(service)]);
    first.artworks.length = 0;
    expect(second.artworks.map((artwork) => artwork.id)).toEqual([1]);
    await expect(search(service)).resolves.toMatchObject({ artworks: [{ id: 1 }] });
  });

  it('parses the shared body once for every caller waiting on it', async () => {
    const parses = [vi.spyOn(VocabularySchema, 'safeParse'), vi.spyOn(VocabularySchema, 'parse')];
    const { service, fetch } = createTestService(
      scriptedFetch(jsonResponder(LIVE_ENVELOPES.vocabulary)),
    );
    const [first, second] = await Promise.all([vocabulary(service), vocabulary(service)]);
    expect(second).toEqual(first);
    first.buckets.length = 0;
    expect(second.buckets.length).toBeGreaterThan(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(parses.reduce((total, spy) => total + spy.mock.calls.length, 0)).toBe(1);
  });

  it('logs a join to the process log only, so no caller learns what another one asked', async () => {
    const processLog = vi.spyOn(logger, 'debug');
    const { service } = createTestService(scriptedFetch(emptyResponder));
    const starter = makeCtx();
    const joiner = makeCtx();
    await Promise.all([search(service, starter), search(service, joiner)]);
    for (const ctx of [starter, joiner]) {
      const calls = (ctx.log as MockContextLogger).calls;
      expect(calls.some((c) => /join/i.test(c.msg))).toBe(false);
    }
    expect(processLog).toHaveBeenCalledWith(
      'Art Institute API request joined',
      expect.objectContaining({
        requestId: joiner.requestId,
        extra: expect.objectContaining({ path: '/artworks/search' }),
      }),
    );
  });
});

// --- Pacer -----------------------------------------------------------------------------

describe('AicService pacer', () => {
  function shedPacer(retryAfter?: number): Pacer & { run: ReturnType<typeof vi.fn> } {
    return {
      cooldown: { consecutive: 0, remainingMs: 0 },
      dispose: vi.fn(),
      [Symbol.dispose]: vi.fn(),
      run: vi.fn(async () => {
        throw rateLimited('queue shed', {
          reason: 'pacer_shed',
          shedKind: 'wait_projected',
          ...(retryAfter !== undefined ? { retryAfter } : {}),
        });
      }),
    };
  }

  it('rethrows a pacer shed as rate_limited, keeping retryAfter, without retrying or fetching', async () => {
    const pacer = shedPacer(12);
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder), { pacer });
    const error = await rejection(service.searchArtworks(artworkParams(), makeCtx()));
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({ reason: 'rate_limited', retryAfter: 12 });
    expect(error.data?.reason).not.toBe('pacer_shed');
    expect(error.cause).toBeInstanceOf(McpError);
    expect(pacer.run).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('omits retryAfter when the shed carried none', async () => {
    const { service } = createTestService(scriptedFetch(emptyResponder), { pacer: shedPacer() });
    const error = await rejection(service.searchArtworks(artworkParams(), makeCtx()));
    expect(error.data).toMatchObject({ reason: 'rate_limited' });
    expect(error.data).not.toHaveProperty('retryAfter');
  });

  it('lets other errors from the pacer through unchanged', async () => {
    const pacer = shedPacer();
    pacer.run.mockRejectedValue(new McpError(JsonRpcErrorCode.RequestCancelled, 'queue disposed'));
    const { service } = createTestService(scriptedFetch(emptyResponder), { pacer });
    const error = await rejection(service.searchArtworks(artworkParams(), makeCtx()));
    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('paces every attempt, bounding queue time by the remaining deadline', async () => {
    const calls: { maxWaitMs?: number; signal?: AbortSignal }[] = [];
    const inner = createPacer({ name: 'aic-test-spy' });
    const pacer: Pacer = {
      get cooldown() {
        return inner.cooldown;
      },
      dispose: () => inner.dispose(),
      [Symbol.dispose]: () => inner.dispose(),
      run: (task, options) => {
        calls.push({
          ...(options?.maxWaitMs !== undefined ? { maxWaitMs: options.maxWaitMs } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        return inner.run(task, options);
      },
    };
    const { service } = createTestService(scriptedFetch(jsonResponder({}, 503), emptyResponder), {
      pacer,
      retry: { baseDelayMs: 0, deadlineMs: 5_000 },
    });
    await service.searchArtworks(artworkParams(), makeCtx());
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.maxWaitMs).toBeGreaterThan(0);
      expect(call.maxWaitMs).toBeLessThanOrEqual(5_000);
      expect(call.signal).toBeInstanceOf(AbortSignal);
    }
    inner.dispose();
  });

  it('does not touch the pacer on a cache hit', async () => {
    const pacer = shedPacer();
    const inner = createPacer({ name: 'aic-test-hit' });
    pacer.run.mockImplementation(
      (task: (signal: AbortSignal) => Promise<unknown>, options?: object) =>
        inner.run(task, options),
    );
    const { service } = createTestService(scriptedFetch(emptyResponder), { pacer });
    const ctx = makeCtx();
    await service.searchArtworks(artworkParams({ query: 'a' }), ctx);
    await service.searchArtworks(artworkParams({ query: 'a' }), ctx);
    expect(pacer.run).toHaveBeenCalledTimes(1);
    inner.dispose();
  });

  it('sheds the second call of a real pacer that cannot start it within the deadline', async () => {
    const pacer = createPacer({ name: 'aic-test-gap', minStartGapMs: MINUTE });
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder), { pacer });
    const ctx = makeCtx();
    await service.searchArtworks(artworkParams({ query: 'one' }), ctx);
    const error = await rejection(service.searchArtworks(artworkParams({ query: 'two' }), ctx));
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({ reason: 'rate_limited' });
    expect(fetch).toHaveBeenCalledTimes(1);
    pacer.dispose();
  });

  describe('queue time of the loads linked to an artwork', () => {
    /** Starts one search on a pacer with `gapMs` between starts, so the next request must wait that long. */
    async function behindOneStart(gapMs: number) {
      vi.useFakeTimers();
      const pacer = createPacer({ name: 'aic-test-linked', minStartGapMs: gapMs });
      const made = createTestService(scriptedFetch(emptyResponder), { pacer });
      await made.service.searchArtworks(artworkParams({ query: 'one' }), makeCtx());
      return { ...made, pacer };
    }

    it.each([
      ['sound recordings', (s: TestService['service']) => s.getSounds([soundUuid(1)], makeCtx())],
      ['publication sections', (s: TestService['service']) => s.getSections([1], makeCtx())],
      ['text documents', (s: TestService['service']) => s.getTexts([textUuid(1)], makeCtx())],
    ])('waits up to 12 seconds to load %s, then gives the slot up', async (_kind, load) => {
      const inTime = await behindOneStart(12_000);
      const loaded = load(inTime.service);
      await vi.advanceTimersByTimeAsync(12_000);
      await loaded;
      expect(inTime.fetch).toHaveBeenCalledTimes(2);
      inTime.pacer.dispose();

      const tooLate = await behindOneStart(12_001);
      const shed = rejection(load(tooLate.service));
      await vi.advanceTimersByTimeAsync(12_001);
      const error = await shed;
      expect(error.data).toMatchObject({ reason: 'rate_limited' });
      expect(tooLate.fetch).toHaveBeenCalledTimes(1);
      tooLate.pacer.dispose();
    });

    // Below the 10 s base cooldown, so queued widths give way to linked loads.
    it('waits up to 9 seconds to load alternate image widths, then gives the slot up', async () => {
      const inTime = await behindOneStart(9_000);
      const loaded = inTime.service.getImageWidths([imageUuid(1)], makeCtx());
      await vi.advanceTimersByTimeAsync(9_000);
      await loaded;
      expect(inTime.fetch).toHaveBeenCalledTimes(2);
      inTime.pacer.dispose();

      const tooLate = await behindOneStart(9_001);
      const shed = rejection(tooLate.service.getImageWidths([imageUuid(1)], makeCtx()));
      await vi.advanceTimersByTimeAsync(9_001);
      const error = await shed;
      expect(error.data).toMatchObject({ reason: 'rate_limited' });
      expect(tooLate.fetch).toHaveBeenCalledTimes(1);
      tooLate.pacer.dispose();
    });

    it('holds a load too long for one GET to the same 12 seconds', async () => {
      const uuids = Array.from({ length: 100 }, (_, index) => soundUuid(index + 1));
      const inTime = await behindOneStart(12_000);
      const loaded = inTime.service.getSounds(uuids, makeCtx());
      await vi.advanceTimersByTimeAsync(12_000);
      await loaded;
      expect(inTime.fetch).toHaveBeenCalledTimes(2);
      expect(searchCallOf(inTime.fetch, 1).method).toBe('POST');
      inTime.pacer.dispose();

      const tooLate = await behindOneStart(12_001);
      const shed = rejection(tooLate.service.getSounds(uuids, makeCtx()));
      await vi.advanceTimersByTimeAsync(12_001);
      const error = await shed;
      expect(error.data).toMatchObject({ reason: 'rate_limited' });
      expect(tooLate.fetch).toHaveBeenCalledTimes(1);
      tooLate.pacer.dispose();
    });

    it.each<[string, (s: TestService['service']) => Promise<unknown>]>([
      ['artworks by id', (s) => s.getArtworks([1], [], makeCtx())],
      ['an artworks search', (s) => s.searchArtworks(artworkParams({ query: 'two' }), makeCtx())],
      ['agents by id', (s) => s.getAgents([1], makeCtx())],
      [
        'an agents search',
        (s) => s.searchAgents({ artists_only: true, limit: 10, page: 1, query: 'two' }, makeCtx()),
      ],
      ['the artist counts', (s) => s.artistWorkStats([1], makeCtx())],
      [
        'an exhibitions search',
        (s) =>
          s.searchExhibitions({ limit: 10, page: 1, sort: 'start_desc', when: 'any' }, makeCtx()),
      ],
      [
        'an audio-guide search',
        (s) => s.searchMobileSounds({ limit: 2, page: 1, query: 'two' }, makeCtx()),
      ],
      [
        'a vocabulary',
        (s) => s.aggregate('style_titles.keyword', { public_domain_only: false }, makeCtx()),
      ],
    ])('lets %s wait out its whole deadline', async (_kind, request) => {
      const { fetch, pacer, service } = await behindOneStart(19_000);
      const pending = request(service);
      await vi.advanceTimersByTimeAsync(19_000);
      await pending;
      expect(fetch).toHaveBeenCalledTimes(2);
      pacer.dispose();
    });

    it('lets a later chunk of an ids listing wait out what remains of the deadline', async () => {
      vi.useFakeTimers();
      const pacer = createPacer({ name: 'aic-test-linked-chunk', minStartGapMs: 19_000 });
      const { fetch, service } = createTestService(scriptedFetch(jsonResponder(envelope([]))), {
        pacer,
      });
      const pending = service.getArtworks(idsOfWidth(16), [], makeCtx());
      await vi.advanceTimersByTimeAsync(19_000);
      await pending;
      expect(fetch).toHaveBeenCalledTimes(2);
      pacer.dispose();
    });

    it('gives a retried load its own 12 seconds, inside the same deadline', async () => {
      vi.useFakeTimers();
      const pacer = createPacer({ name: 'aic-test-linked-retry', minStartGapMs: 9_000 });
      const ok = emptyResponder;
      const { fetch, service } = createTestService(scriptedFetch(ok, jsonResponder({}, 503), ok), {
        pacer,
      });
      await service.searchArtworks(artworkParams({ query: 'one' }), makeCtx());
      const loaded = service.getSounds([soundUuid(1)], makeCtx());
      await vi.advanceTimersByTimeAsync(18_000);
      await loaded;
      expect(fetch).toHaveBeenCalledTimes(3);
      pacer.dispose();
    });

    it('holds a retried load to 12 seconds too', async () => {
      vi.useFakeTimers();
      const pacer = createPacer({ name: 'aic-test-linked-retry-cap', minStartGapMs: 12_001 });
      const { fetch, service } = createTestService(
        scriptedFetch(jsonResponder({}, 503), jsonResponder(envelope([]))),
        { pacer },
      );
      const shed = rejection(service.getSounds([soundUuid(1)], makeCtx()));
      await vi.advanceTimersByTimeAsync(12_001);
      const error = await shed;
      expect(error.data).toMatchObject({ reason: 'rate_limited' });
      expect(fetch).toHaveBeenCalledTimes(1);
      pacer.dispose();
    });

    it('clips the wait to what remains of a shorter deadline', async () => {
      vi.useFakeTimers();
      const pacer = createPacer({ name: 'aic-test-linked-clip', minStartGapMs: 6_000 });
      const { fetch, service } = createTestService(scriptedFetch(emptyResponder), {
        pacer,
        retry: { baseDelayMs: 0, deadlineMs: 5_000 },
      });
      await service.searchArtworks(artworkParams({ query: 'one' }), makeCtx());
      const error = await rejection(service.getSounds([soundUuid(1)], makeCtx()));
      expect(error.data).toMatchObject({ reason: 'rate_limited' });
      expect(fetch).toHaveBeenCalledTimes(1);
      pacer.dispose();
    });
  });

  it('holds retries and new arrivals behind the production 429 cooldown', async () => {
    vi.useFakeTimers();
    const { service, fetch } = createTestService(
      scriptedFetch(jsonResponder({}, 429), emptyResponder),
      { productionPacer: true },
    );
    const first = service.getArtworks([1], [], makeCtx());
    await vi.advanceTimersByTimeAsync(1);
    const second = service.getArtworks([2], [], makeCtx());
    await vi.advanceTimersByTimeAsync(9_998);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_001);
    await Promise.all([first, second]);
    expect(fetch).toHaveBeenCalledTimes(3);
    service.dispose();
  });

  it('admits five starts every six seconds at the default rate across a minute boundary', async () => {
    vi.useFakeTimers();
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder), {
      productionPacer: true,
    });
    const load = (id: number) => service.getArtworks([id], [], makeCtx());
    const first = Promise.all([load(1), load(1), load(2), load(3), load(4), load(5)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(5);
    await first;
    await load(1);
    for (let started = 5; started <= 50; started += 5) {
      const next = Promise.all(Array.from({ length: 5 }, (_, i) => load(started + i + 1)));
      await vi.advanceTimersByTimeAsync(5_999);
      expect(fetch).toHaveBeenCalledTimes(started);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledTimes(started + 5);
      await next;
    }
    service.dispose();
  });

  it('keeps the minute limit when a burst would cross a six-request budget', async () => {
    vi.useFakeTimers();
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder), {
      productionPacer: true,
      requestsPerMinute: 6,
    });
    const load = (id: number) => service.getArtworks([id], [], makeCtx());
    const first = Promise.all([1, 2, 3, 4, 5].map(load));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(5);
    await first;
    await vi.advanceTimersByTimeAsync(49_999);
    const next = Promise.all([load(6), load(7)]);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fetch).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(7);
    await next;
    service.dispose();
  });

  it('builds a production pacer from requestsPerMinute when none is injected', async () => {
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder), {
      productionPacer: true,
      requestsPerMinute: 1,
    });
    const ctx = makeCtx();
    await service.searchArtworks(artworkParams({ query: 'one' }), ctx);
    const error = await rejection(service.searchArtworks(artworkParams({ query: 'two' }), ctx));
    expect(error.data).toMatchObject({ reason: 'rate_limited' });
    expect(fetch).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it('closes the production pacer on dispose', async () => {
    const { service } = createTestService(scriptedFetch(emptyResponder), { productionPacer: true });
    await service.searchArtworks(artworkParams(), makeCtx());
    expect(() => service.dispose()).not.toThrow();
    expect(() => service.dispose()).not.toThrow();
  });

  it('disposes an injected pacer', () => {
    const pacer = shedPacer();
    const { service } = createTestService(scriptedFetch(emptyResponder), { pacer });
    service.dispose();
    expect(pacer.dispose).toHaveBeenCalledTimes(1);
  });

  describe('secondary-priority queue isolation', () => {
    it('exports LINKED_LOAD_MAX_WAIT_MS as 12 seconds', () => {
      expect(LINKED_LOAD_MAX_WAIT_MS).toBe(12_000);
    });

    it('runs concurrent secondary calls in parallel without delay when burst slots are open', async () => {
      const fetch = scriptedFetch(barrier(4)(emptyResponder));
      const { service } = createTestService(fetch, { productionPacer: true });
      try {
        await Promise.all([
          service.getSounds([soundUuid(1)], makeCtx()),
          service.getSections([1], makeCtx()),
          service.getTexts([textUuid(1)], makeCtx()),
          service.getImageWidths([imageUuid(1)], makeCtx()),
        ]);
        expect(fetch).toHaveBeenCalledTimes(4);
      } finally {
        service.dispose();
      }
    });

    it('lets required primary calls overtake queued secondary calls under burst exhaustion', async () => {
      vi.useFakeTimers();
      const order: string[] = [];
      const fetch = scriptedFetch((url, init) => {
        order.push(new URL(url).pathname);
        return emptyResponder(url, init);
      });
      const { service } = createTestService(fetch, { productionPacer: true });
      try {
        // Exhaust the 5-start burst at t = 0.
        await Promise.all([1, 2, 3, 4, 5].map((id) => service.getArtworks([id], [], makeCtx())));
        order.length = 0;

        // Queue 6 secondary calls while the burst window is full; at most 1 parks in the pacer.
        const secondaries = [
          service.getSounds([soundUuid(1)], makeCtx()),
          service.getSounds([soundUuid(2)], makeCtx()),
          service.getSections([1], makeCtx()),
          service.getSections([2], makeCtx()),
          service.getTexts([textUuid(1)], makeCtx()),
          service.getTexts([textUuid(2)], makeCtx()),
        ];

        // Required primary calls arrive after the secondary burst and must run on the next window.
        const primaries = [
          service.searchArtworks(artworkParams({ query: 'p1' }), makeCtx()),
          service.searchArtworks(artworkParams({ query: 'p2' }), makeCtx()),
          service.searchArtworks(artworkParams({ query: 'p3' }), makeCtx()),
          service.searchArtworks(artworkParams({ query: 'p4' }), makeCtx()),
        ];

        await vi.advanceTimersByTimeAsync(6_000);
        await Promise.all(primaries);
        // On the 6s window, all 4 primaries dispatched alongside the single parked secondary.
        expect(order.filter((p) => p === '/api/v1/artworks/search')).toHaveLength(4);
        expect(order).toHaveLength(5);

        // Remaining secondaries drain on subsequent windows.
        await vi.advanceTimersByTimeAsync(6_000);
        await Promise.all(secondaries);
        expect(order).toHaveLength(10);
      } finally {
        service.dispose();
      }
    });

    it('holds secondary calls behind a 429 cooldown so primaries dispatch first and 9s widths shed immediately', async () => {
      vi.useFakeTimers();
      const order: string[] = [];
      let first = true;
      const fetch = scriptedFetch((url, init) => {
        const path = new URL(url).pathname;
        order.push(path);
        if (first) {
          first = false;
          return jsonResponder({}, 429)(url, init);
        }
        return emptyResponder(url, init);
      });
      const { service } = createTestService(fetch, {
        productionPacer: true,
        retry: { baseDelayMs: 0, maxRetries: 0 },
      });
      try {
        // Trigger a 10s cooldown on the pacer.
        await rejection(service.searchArtworks(artworkParams({ query: 'trigger' }), makeCtx()));
        order.length = 0;

        // 9s image widths cannot outlast the 10s cooldown and shed immediately without retrying.
        const widthError = await rejection(service.getImageWidths([imageUuid(1)], makeCtx()));
        expect(widthError.code).toBe(JsonRpcErrorCode.RateLimited);
        expect(widthError.data).toMatchObject({ reason: 'rate_limited', retryAfter: 10 });
        expect(order).toEqual([]);

        // 12s linked sound queues in #secondaryQueue behind the cooldown.
        const sound = service.getSounds([soundUuid(1)], makeCtx());
        // A primary arriving later enters the pacer directly and dispatches before the queued secondary.
        await vi.advanceTimersByTimeAsync(2_000);
        const primary = service.searchArtworks(artworkParams({ query: 'after' }), makeCtx());

        await vi.advanceTimersByTimeAsync(7_999);
        expect(order).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.all([primary, sound]);
        expect(order).toEqual(['/api/v1/artworks/search', '/api/v1/sounds/search']);
      } finally {
        service.dispose();
      }
    });

    it('wakes a queued 12s secondary call once a 10s cooldown ends even with no primary traffic', async () => {
      vi.useFakeTimers();
      const { service, fetch } = createTestService(
        scriptedFetch(jsonResponder({}, 429), emptyResponder),
        { productionPacer: true, retry: { baseDelayMs: 0, maxRetries: 0 } },
      );
      try {
        await rejection(service.searchArtworks(artworkParams({ query: 'trigger' }), makeCtx()));
        const sound = service.getSounds([soundUuid(1)], makeCtx());
        await vi.advanceTimersByTimeAsync(9_999);
        expect(fetch).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await sound;
        expect(fetch).toHaveBeenCalledTimes(2);
      } finally {
        service.dispose();
      }
    });

    it('sheds queued secondary waiters on maxWaitMs without retrying and cancels immediately on ctx.signal', async () => {
      vi.useFakeTimers();
      const pacer = createPacer({ name: 'aic-test-sec-budget', minStartGapMs: 11_000 });
      const { service, fetch } = createTestService(scriptedFetch(emptyResponder), { pacer });
      try {
        await service.searchArtworks(artworkParams({ query: 'seed' }), makeCtx());
        // First secondary parks in pacer (waits 11s <= 12s).
        const parked = service.getSounds([soundUuid(1)], makeCtx());
        // Second secondary waits in #secondaryQueue with a 9s budget and sheds at 9s.
        const shed = rejection(service.getImageWidths([imageUuid(1)], makeCtx()));
        // Third secondary waits in #secondaryQueue and is cancelled by its caller at 1s.
        const controller = new AbortController();
        const cancelReason = new DOMException('caller cancelled', 'AbortError');
        const cancelled = rejectionOf(
          service.getTexts([textUuid(1)], createMockContext({ signal: controller.signal })),
        );

        await vi.advanceTimersByTimeAsync(1_000);
        controller.abort(cancelReason);
        expect(await cancelled).toBe(cancelReason);

        await vi.advanceTimersByTimeAsync(8_000);
        const shedError = await shed;
        expect(shedError.code).toBe(JsonRpcErrorCode.RateLimited);
        expect(shedError.data).toMatchObject({ reason: 'rate_limited' });
        expect(shedError.cause).toBeInstanceOf(McpError);
        expect((shedError.cause as McpError).data).toMatchObject({ reason: 'pacer_shed' });

        await vi.advanceTimersByTimeAsync(2_000);
        await parked;
        // Only seed + parked ran; neither the shed nor the cancelled secondary hit fetch.
        expect(fetch).toHaveBeenCalledTimes(2);
      } finally {
        service.dispose();
      }
    });

    it('rejects queued secondary waiters with RequestCancelled on dispose', async () => {
      vi.useFakeTimers();
      const pacer = createPacer({ name: 'aic-test-sec-dispose', minStartGapMs: 10_000 });
      const { service, fetch } = createTestService(scriptedFetch(emptyResponder), { pacer });
      await service.searchArtworks(artworkParams({ query: 'seed' }), makeCtx());
      const parked = rejection(service.getSounds([soundUuid(1)], makeCtx()));
      const queued = rejection(service.getSections([1], makeCtx()));
      service.dispose();
      expect((await parked).code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect((await queued).code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('forwards maxWaitMs and priority from getByIds across chunks', async () => {
      vi.useFakeTimers();
      const order: string[] = [];
      const pacer = createPacer({ name: 'aic-test-getbyids-limits', minStartGapMs: 5_000 });
      const fetch = scriptedFetch((url, init) => {
        order.push(new URL(url).pathname);
        return jsonResponder(envelope([]))(url, init);
      });
      const client = new AicClient({
        contact: TEST_CONTACT,
        version: TEST_VERSION,
        fetch,
        pacer,
        retry: { baseDelayMs: 0 },
      });
      try {
        // Seed one start so subsequent calls must queue.
        await client.getByIds('/artworks', [1], 'id', makeCtx());
        order.length = 0;

        // Park one secondary in pacer, then queue a secondary getByIds behind it.
        const parked = client.getByIds('/artworks', [2], 'id', makeCtx(), {
          maxWaitMs: 12_000,
          priority: 'secondary',
        });
        const secondaryByIds = client.getByIds('/events', [10], 'id', makeCtx(), {
          maxWaitMs: 4_000,
          priority: 'secondary',
        });
        // Primary arrives and overtakes the queued secondary getByIds.
        const primary = client.getByIds('/agents', [99], 'id', makeCtx());

        // secondaryByIds has maxWaitMs: 4_000 so it sheds before the 5s slot opens.
        const shed = rejection(secondaryByIds);
        await vi.advanceTimersByTimeAsync(4_000);
        expect((await shed).data).toMatchObject({ reason: 'rate_limited' });

        await vi.advanceTimersByTimeAsync(6_000);
        await Promise.all([parked, primary]);
        expect(order).toEqual(['/api/v1/artworks', '/api/v1/agents']);
      } finally {
        client.dispose();
      }
    });

    it('preserves maxWaitMs and priority while clipping deadlineMs on subsequent getByIds chunks', async () => {
      vi.useFakeTimers();
      const pacer = createPacer({ name: 'aic-test-getbyids-chunks', minStartGapMs: 4_000 });
      const fetch = scriptedFetch(jsonResponder(envelope([])));
      const client = new AicClient({
        contact: TEST_CONTACT,
        version: TEST_VERSION,
        fetch,
        pacer,
        retry: { baseDelayMs: 0, deadlineMs: 10_000 },
      });
      try {
        const wideFields = `${'id,'.repeat(120)}title`;
        const multiChunkIds = idsOfWidth(16);
        // Chunk 1 starts immediately (t=0); chunk 2 waits 4s (within maxWaitMs 3_500? No -> sheds!).
        const shed = rejection(
          client.getByIds('/events', multiChunkIds, wideFields, makeCtx(), {
            maxWaitMs: 3_500,
            priority: 'secondary',
          }),
        );
        await vi.advanceTimersByTimeAsync(4_000);
        const error = await shed;
        expect(error.data).toMatchObject({ reason: 'rate_limited' });
        expect(fetch).toHaveBeenCalledTimes(1);
      } finally {
        client.dispose();
      }
    });
  });
});

// --- Byte ceiling ------------------------------------------------------------------------

describe('AicService body ceiling', () => {
  const noRetry = { retry: { baseDelayMs: 0, maxRetries: 0 } };

  it('accepts a body of exactly 5 MiB', async () => {
    const { service } = createTestService(
      scriptedFetch(textResponder(envelopeOfBytes(5 * MIB))),
      noRetry,
    );
    await expect(service.searchArtworks(artworkParams(), makeCtx())).resolves.toMatchObject({
      artworks: [],
    });
  });

  it('rejects a body one byte past 5 MiB as an unreadable response', async () => {
    const { service } = createTestService(
      scriptedFetch(textResponder(envelopeOfBytes(5 * MIB + 1))),
      noRetry,
    );
    const error = await rejection(service.searchArtworks(artworkParams(), makeCtx()));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toContain('unreadable response');
    expect(error.data).toMatchObject({ status: 200 });
  });

  it('stops reading and cancels the stream once the ceiling is passed', async () => {
    const chunk = new Uint8Array(MIB).fill(0x78);
    const body = streamingBody(Array.from({ length: 20 }, () => chunk));
    const { service } = createTestService(scriptedFetch(body.responder), noRetry);
    await rejection(service.searchArtworks(artworkParams(), makeCtx()));
    expect(body.cancelled()).toBe(true);
    expect(body.pulled()).toBeLessThan(10);
  });

  it('counts bytes, not characters', async () => {
    const twoByteChars = 'é'.repeat(2_700_000);
    const text = JSON.stringify({ data: [], info: { license_text: twoByteChars } });
    expect(text.length).toBeLessThan(5 * MIB);
    expect(new TextEncoder().encode(text).byteLength).toBeGreaterThan(5 * MIB);
    const { service } = createTestService(scriptedFetch(textResponder(text)), noRetry);
    const error = await rejection(service.searchArtworks(artworkParams(), makeCtx()));
    expect(error.message).toContain('unreadable response');
  });

  it('treats an oversized error body as unreadable rather than as the error it carries', async () => {
    const { service } = createTestService(
      scriptedFetch(textResponder(envelopeOfBytes(5 * MIB + 1), 400)),
      noRetry,
    );
    const error = await rejection(service.searchArtworks(artworkParams(), makeCtx()));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });

  it('decodes a multi-byte character split across stream chunks', async () => {
    const title = 'Café 漢字 \u{1f3a8}';
    const bytes = new TextEncoder().encode(
      JSON.stringify(searchEnvelope([artworkRecord(1, { title })])),
    );
    const at =
      new TextEncoder().encode(
        JSON.stringify(searchEnvelope([artworkRecord(1, { title })])).split('Caf')[0] ?? '',
      ).length + 4;
    const { service } = createTestService(
      scriptedFetch(
        streamingBody([bytes.slice(0, at), bytes.slice(at, at + 3), bytes.slice(at + 3)]).responder,
      ),
    );
    const result = await service.searchArtworks(artworkParams(), makeCtx());
    expect(result.artworks[0]?.title).toBe(title);
  });

  it('reads a response with no body as empty, which is not a valid envelope', async () => {
    const { service } = createTestService(
      scriptedFetch(() => new Response(null, { status: 200 })),
      noRetry,
    );
    const error = await rejection(service.searchArtworks(artworkParams(), makeCtx()));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });
});

// --- Cache -----------------------------------------------------------------------------------

describe('AicService cache', () => {
  const ctx = makeCtx();

  it('serves an identical request from cache without spending a fetch', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(jsonResponder(searchEnvelope([artworkRecord(1)], 1))),
    );
    const first = await service.searchArtworks(artworkParams({ query: 'water' }), ctx);
    const second = await service.searchArtworks(artworkParams({ query: 'water' }), ctx);
    expect(second).toEqual(first);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('logs a cache hit to the process log only, so no caller learns what another one asked', async () => {
    const processLog = vi.spyOn(logger, 'debug');
    const { service } = createTestService(scriptedFetch(emptyResponder));
    const logCtx = makeCtx();
    await service.searchArtworks(artworkParams(), logCtx);
    await service.searchArtworks(artworkParams(), logCtx);
    const calls = (logCtx.log as MockContextLogger).calls;
    expect(calls.some((c) => c.msg.includes('cache hit'))).toBe(false);
    expect(processLog).toHaveBeenCalledWith(
      'Art Institute API cache hit',
      expect.objectContaining({
        requestId: logCtx.requestId,
        extra: expect.objectContaining({ path: '/artworks/search' }),
      }),
    );
  });

  it('keys by the full request, so any changed parameter is a miss', async () => {
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    await service.searchArtworks(artworkParams({ query: 'a' }), ctx);
    await service.searchArtworks(artworkParams({ query: 'b' }), ctx);
    await service.searchArtworks(artworkParams({ query: 'a', page: 2 }), ctx);
    await service.searchArtworks(artworkParams({ query: 'a', limit: 20 }), ctx);
    await service.searchArtworks(artworkParams({ query: 'a', public_domain_only: true }), ctx);
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('does not cache failures', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(jsonResponder({}, 429, { 'retry-after': '30' }), emptyResponder),
    );
    await rejection(service.searchArtworks(artworkParams(), ctx));
    await expect(service.searchArtworks(artworkParams(), ctx)).resolves.toMatchObject({ total: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not cache an unreadable 200', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(textResponder('nope'), emptyResponder),
      { retry: { baseDelayMs: 0, maxRetries: 0 } },
    );
    await rejection(service.searchArtworks(artworkParams(), ctx));
    await service.searchArtworks(artworkParams(), ctx);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  const kinds = [
    [
      'artwork search',
      15 * MINUTE,
      (s: ReturnType<typeof createTestService>['service']) =>
        s.searchArtworks(artworkParams(), ctx),
    ],
    [
      'agent search',
      15 * MINUTE,
      (s: ReturnType<typeof createTestService>['service']) =>
        s.searchAgents({ query: 'a', artists_only: true, limit: 5, page: 1 }, ctx),
    ],
    [
      'exhibition search',
      15 * MINUTE,
      (s: ReturnType<typeof createTestService>['service']) =>
        s.searchExhibitions({ sort: 'start_desc', when: 'any', limit: 5, page: 1 }, ctx),
    ],
    [
      'mobile sound search',
      15 * MINUTE,
      (s: ReturnType<typeof createTestService>['service']) =>
        s.searchMobileSounds({ query: 'a', limit: 5, page: 1 }, ctx),
    ],
    [
      'artist work stats',
      15 * MINUTE,
      (s: ReturnType<typeof createTestService>['service']) => s.artistWorkStats([1], ctx),
    ],
    [
      'artworks by id',
      6 * 60 * MINUTE,
      (s: ReturnType<typeof createTestService>['service']) => s.getArtworks([1], [], ctx),
    ],
    [
      'agents by id',
      6 * 60 * MINUTE,
      (s: ReturnType<typeof createTestService>['service']) => s.getAgents([1], ctx),
    ],
    [
      'sounds by id',
      6 * 60 * MINUTE,
      (s: ReturnType<typeof createTestService>['service']) => s.getSounds([soundUuid(1)], ctx),
    ],
    [
      'sections by id',
      6 * 60 * MINUTE,
      (s: ReturnType<typeof createTestService>['service']) => s.getSections([1], ctx),
    ],
    [
      'texts by id',
      6 * 60 * MINUTE,
      (s: ReturnType<typeof createTestService>['service']) => s.getTexts([textUuid(1)], ctx),
    ],
    [
      'vocabulary aggregation',
      24 * 60 * MINUTE,
      (s: ReturnType<typeof createTestService>['service']) =>
        s.aggregate('department_title.keyword', { public_domain_only: false }, ctx),
    ],
  ] as const;

  it.each(kinds)('%s is cached for its TTL and refetched at expiry', async (_name, ttl, call) => {
    const { service, fetch, clock } = createTestService(scriptedFetch(emptyResponder));
    await call(service);
    clock.now += ttl - 1;
    await call(service);
    expect(fetch).toHaveBeenCalledTimes(1);
    clock.now += 1;
    await call(service);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('shares nothing between distinct kinds of request', async () => {
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(envelope([]))));
    await service.getArtworks([1], [], ctx);
    await service.getAgents([1], ctx);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('caches a body up to 2 MiB and refuses to cache a larger one', async () => {
    const small = createTestService(scriptedFetch(textResponder(envelopeOfBytes(2 * MIB))));
    await small.service.searchArtworks(artworkParams(), ctx);
    await small.service.searchArtworks(artworkParams(), ctx);
    expect(small.fetch).toHaveBeenCalledTimes(1);

    const large = createTestService(scriptedFetch(textResponder(envelopeOfBytes(2 * MIB + 1))));
    await large.service.searchArtworks(artworkParams(), ctx);
    await large.service.searchArtworks(artworkParams(), ctx);
    expect(large.fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps a cached result independent of what a caller does to it', async () => {
    const { service } = createTestService(
      scriptedFetch(jsonResponder(searchEnvelope([artworkRecord(1)], 1))),
    );
    const first = await service.searchArtworks(artworkParams(), ctx);
    first.artworks.length = 0;
    const second = await service.searchArtworks(artworkParams(), ctx);
    expect(second.artworks).toHaveLength(1);
  });
});

// --- searchArtworks ------------------------------------------------------------------------------

describe('AicService.searchArtworks', () => {
  const ctx = makeCtx();
  const run = async (
    params: Parameters<typeof artworkParams>[0],
    response: ReturnType<typeof jsonResponder> = emptyResponder,
  ) => {
    const test = createTestService(scriptedFetch(response));
    const result = await test.service.searchArtworks(artworkParams(params), ctx);
    return { ...test, result, body: searchBodyOf(urlOfCall(test.fetch)) };
  };

  it('sends a bare popularity search with only paging and the field allowlist', async () => {
    const { body, result } = await run({});
    expect(body).toEqual({
      page: 1,
      limit: 10,
      fields: expect.stringContaining('id,title,main_reference_number,fiscal_year,artist_display'),
      preference: SEARCH_PREFERENCE,
    });
    expect(result.sort_applied).toBe('popularity');
  });

  it('requests exactly the documented field allowlist', async () => {
    const { body } = await run({});
    expect(body.fields).toBe(
      'id,title,main_reference_number,fiscal_year,artist_display,artist_id,publishing_verification_level,date_display,date_start,date_end,medium_display,dimensions,artwork_type_title,department_title,place_of_origin,is_public_domain,is_on_view,gallery_title,image_id,thumbnail',
    );
  });

  it.each([true, false])(
    'proves a zero count when the vocabulary alone overflows (artist %s)',
    async (includeArtist) => {
      const wide = 'Ä'.repeat(120);
      const { service, fetch } = createTestService(scriptedFetch(behindFirewall(emptyResponder)));
      const { total, artworks } = await service.searchArtworks(
        artworkParams({
          ...(includeArtist ? { artist: 'Adler and Sullivan' } : {}),
          department: wide,
          artwork_type: wide,
          style: wide,
          classification: wide,
          material: wide,
          subject: wide,
          theme: wide,
          technique: wide,
          gallery: wide,
          place_of_origin: wide,
          query: '水'.repeat(200),
          provenance_text: '水'.repeat(200),
          exhibition_text: '水'.repeat(200),
          limit: 100,
          page: 10,
        }),
        ctx,
      );
      expect(total).toBe(0);
      expect(artworks).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(1);
      const sent = searchCallOf(fetch);
      expect(
        sent.body.limit ?? JSON.parse(new URL(sent.url).searchParams.get('params') ?? '{}').limit,
      ).toBe(0);
      expect(Buffer.byteLength(String(sent.init.body))).toBeLessThan(POST_BODY_LIMIT);
      expect(JSON.stringify(sent.body.query)).toContain('keyword');
    },
  );

  it('filters text through a simple_query_string must clause and keeps q for ranking', async () => {
    const { body, result } = await run({ query: 'water lilies' });
    expect(body.q).toBe('water lilies');
    expect(body.query).toEqual({
      bool: { must: [{ simple_query_string: { query: 'water lilies', default_operator: 'and' } }] },
    });
    expect(result.sort_applied).toBe('relevance');
  });

  it('maps every structured filter to a bool.filter clause', async () => {
    const { body } = await run({
      artist: 'Test Artist',
      artist_id: 900,
      department: 'PC-10',
      artwork_type: 'Painting',
      style: 'TM-1',
      subject: 'landscape',
      classification: 'oil on canvas',
      place_of_origin: 'France',
      gallery: 'Gallery 240',
      public_domain_only: true,
      on_view_only: true,
      has_image: true,
      has_sound: true,
    });
    const filter = (body.query as { bool: { filter: unknown[] } }).bool.filter;
    expect(filter).toEqual([
      { match: { artist_titles: { query: 'Test Artist', operator: 'and' } } },
      { term: { artist_ids: 900 } },
      { term: { department_id: 'PC-10' } },
      { term: { 'artwork_type_title.keyword': { value: 'Painting', case_insensitive: true } } },
      { term: { style_ids: 'TM-1' } },
      { term: { 'subject_titles.keyword': { value: 'landscape', case_insensitive: true } } },
      {
        term: {
          'classification_titles.keyword': { value: 'oil on canvas', case_insensitive: true },
        },
      },
      { term: { 'place_of_origin.keyword': { value: 'France', case_insensitive: true } } },
      { term: { 'gallery_title.keyword': { value: 'Gallery 240', case_insensitive: true } } },
      { term: { is_public_domain: true } },
      { term: { is_on_view: true } },
      {
        bool: {
          should: [{ exists: { field: 'image_id' } }, { exists: { field: 'alt_image_ids' } }],
        },
      },
      { exists: { field: 'sound_ids' } },
    ]);
  });

  describe('has_image and has_sound over records', () => {
    /**
     * Evaluates the clause subset these flags send: `exists` (false for null, a missing field, or an
     * empty array, as in Elasticsearch) and a `bool` holding only `should`, which needs one match.
     * Any other shape throws, so a clause the evaluator cannot read never passes.
     */
    const matches = (clause: unknown, record: Record<string, unknown>): boolean => {
      const entries = Object.entries(clause as Record<string, Record<string, unknown>>);
      const [kind, spec] = entries[0] ?? [];
      if (entries.length !== 1 || spec === undefined) throw new Error(JSON.stringify(clause));
      if (kind === 'exists') {
        const value = record[String(spec.field)];
        return value != null && !(Array.isArray(value) && value.length === 0);
      }
      const { should, ...rest } = spec as { should?: unknown[] };
      if (kind !== 'bool' || !should || Object.keys(rest).length > 0) {
        throw new Error(`Unsupported clause ${JSON.stringify(clause)}`);
      }
      return should.some((inner) => matches(inner, record));
    };
    const RECORDS = [
      { id: 1, image_id: IMAGE_ID, alt_image_ids: [], sound_ids: [] },
      { id: 2, image_id: null, alt_image_ids: [ALT_IMAGE_ID], sound_ids: [soundUuid(2)] },
      { id: 3, image_id: IMAGE_ID, alt_image_ids: [ALT_IMAGE_ID], sound_ids: null },
      { id: 4, image_id: null, alt_image_ids: [] },
      { id: 5, alt_image_ids: null, sound_ids: [soundUuid(5)] },
    ];
    const idsMatching = async (params: Parameters<typeof run>[0]) => {
      const query = (await run(params)).body.query as { bool?: { filter?: unknown[] } } | undefined;
      const filter = query?.bool?.filter ?? [];
      return RECORDS.filter((record) => filter.every((clause) => matches(clause, record))).map(
        ({ id }) => id,
      );
    };

    it.each([
      [
        'has_image: primary only, alternate only, and both, never neither',
        { has_image: true },
        [1, 2, 3],
      ],
      ['has_sound: linked recordings only', { has_sound: true }, [2, 5]],
      ['both flags together', { has_image: true, has_sound: true }, [2]],
      ['neither flag', {}, [1, 2, 3, 4, 5]],
      ['both flags false', { has_image: false, has_sound: false }, [1, 2, 3, 4, 5]],
    ] as const)('matches %s', async (_name, params, ids) => {
      expect(await idsMatching(params)).toEqual(ids);
    });
  });

  it('adds no filter clauses for unset optional inputs', async () => {
    const { body } = await run({});
    expect(body).not.toHaveProperty('query');
  });

  it('requires a recorded acquisition year alongside bounds and missing provenance', async () => {
    const { body } = await run({
      acquisition_year: 'recorded',
      acquired_from: 1933,
      acquired_to: 1945,
      provenance: 'unrecorded',
    });
    expect(body.query).toEqual({
      bool: {
        filter: [
          { range: { fiscal_year: { gte: 1933, lte: 1945 } } },
          { exists: { field: 'fiscal_year' } },
        ],
        must_not: [{ exists: { field: 'provenance_text' } }],
      },
    });
  });

  it('keeps both missing-field exclusions alongside date sort and counts-only facets', async () => {
    const { body } = await run({
      acquisition_year: 'unrecorded',
      provenance: 'unrecorded',
      sort: 'date_desc',
      limit: 0,
      facets: ['department'],
    });
    expect(body).toMatchObject({
      limit: 0,
      query: {
        bool: {
          must_not: [
            { range: { date_start: { lt: -8000 } } },
            { range: { date_start: { gt: 2100 } } },
            { exists: { field: 'provenance_text' } },
            { exists: { field: 'fiscal_year' } },
          ],
        },
      },
      aggs: { department: { terms: { field: 'department_title.keyword' } } },
    });
  });

  describe('provenance', () => {
    const HAS_TEXT = { exists: { field: 'provenance_text' } };
    it('requires each searched field even for exclusions and keeps ranking independent', async () => {
      const { body } = await run({
        query: 'Monet',
        provenance: 'recorded',
        provenance_text: '-Palmer',
        exhibition_text: '"Amon Carter" | Paris',
        publishing_level: ['Web Cataloged', 'Web Everything'],
        limit: 0,
      });
      expect(body.q).toBe('Monet');
      expect(body.query).toEqual({
        bool: {
          must: [{ simple_query_string: { query: 'Monet', default_operator: 'and' } }],
          filter: [
            HAS_TEXT,
            {
              simple_query_string: {
                fields: ['provenance_text'],
                query: '-Palmer',
                default_operator: 'and',
              },
            },
            { exists: { field: 'exhibition_history' } },
            {
              simple_query_string: {
                fields: ['exhibition_history'],
                query: '"Amon Carter" | Paris',
                default_operator: 'and',
              },
            },
            { terms: { publishing_verification_level: ['Web Cataloged', 'Web Everything'] } },
          ],
        },
      });
    });

    const PLACEHOLDER_STARTS = [
      { range: { date_start: { lt: -8000 } } },
      { range: { date_start: { gt: 2100 } } },
    ];

    it('requires provenance text for recorded and excludes it for unrecorded', async () => {
      expect((await run({ provenance: 'recorded' })).body.query).toEqual({
        bool: { filter: [HAS_TEXT] },
      });
      expect((await run({ provenance: 'unrecorded' })).body.query).toEqual({
        bool: { must_not: [HAS_TEXT] },
      });
    });

    it('sends the same request unset as absent', async () => {
      const [unset, absent] = await Promise.all([
        run({ provenance: undefined, has_image: true }),
        run({ has_image: true }),
      ]);
      expect(urlOfCall(unset.fetch)).toBe(urlOfCall(absent.fetch));
    });

    it.each([
      ['date_asc', 'unrecorded', { must_not: [...PLACEHOLDER_STARTS, HAS_TEXT] }],
      ['date_desc', 'unrecorded', { must_not: [...PLACEHOLDER_STARTS, HAS_TEXT] }],
      ['date_asc', 'recorded', { filter: [HAS_TEXT], must_not: PLACEHOLDER_STARTS }],
      ['acquired_desc', 'unrecorded', { must_not: [HAS_TEXT] }],
      ['acquired_asc', 'recorded', { filter: [HAS_TEXT] }],
    ] as const)('keeps what a %s sort excludes beside %s', async (sort, provenance, bool) => {
      expect((await run({ sort, provenance })).body.query).toEqual({ bool });
    });

    it.each([
      ['recorded', [HAS_TEXT], undefined],
      ['unrecorded', [], [HAS_TEXT]],
    ] as const)(
      'ANDs %s with the query, every kind of filter, facets, and limit 0',
      async (provenance, required, mustNot) => {
        const { body } = await run({
          provenance,
          query: 'durand-ruel',
          artist_id: 35809,
          department: 'PC-10',
          year_to: 1945,
          acquired_from: 1933,
          public_domain_only: true,
          facets: ['department'],
          limit: 0,
        });
        const { bool } = body.query as { bool: Record<string, unknown> };
        expect(bool.filter).toEqual([
          { term: { artist_ids: 35809 } },
          { term: { department_id: 'PC-10' } },
          { range: { date_start: { lte: 1945 } } },
          { range: { date_start: { gte: -8000 } } },
          { range: { date_end: { lte: 2100 } } },
          { range: { fiscal_year: { gte: 1933 } } },
          ...required,
          { term: { is_public_domain: true } },
        ]);
        expect(bool.must).toEqual([
          { simple_query_string: { query: 'durand-ruel', default_operator: 'and' } },
        ]);
        expect(bool.must_not).toEqual(mustNot);
        expect(body).toMatchObject({ limit: 0, aggs: { department: expect.anything() } });
      },
    );
  });

  it.each([
    [{ year_from: 1800 }, [{ range: { date_end: { gte: 1800 } } }]],
    [{ year_to: 1900 }, [{ range: { date_start: { lte: 1900 } } }]],
    [
      { year_from: 1800, year_to: 1900 },
      [{ range: { date_end: { gte: 1800 } } }, { range: { date_start: { lte: 1900 } } }],
    ],
    [
      { year_from: -500, year_to: -400 },
      [{ range: { date_end: { gte: -500 } } }, { range: { date_start: { lte: -400 } } }],
    ],
  ])('builds an overlap range for %j and bounds out placeholder years', async (years, overlap) => {
    const { body } = await run(years);
    expect((body.query as { bool: { filter: unknown[] } }).bool.filter).toEqual([
      ...overlap,
      { range: { date_start: { gte: -8000 } } },
      { range: { date_end: { lte: 2100 } } },
    ]);
  });

  it('keeps a year of zero as a real bound', async () => {
    const { body } = await run({ year_from: 0 });
    const filter = (body.query as { bool: { filter: unknown[] } }).bool.filter;
    expect(filter[0]).toEqual({ range: { date_end: { gte: 0 } } });
  });

  /** The date sorts' placeholder-year screen: it removes those records and keeps works with no start year. */
  const PLACEHOLDER_START_SCREEN = [
    { range: { date_start: { lt: -8000 } } },
    { range: { date_start: { gt: 2100 } } },
  ];

  it.each([
    ['date_asc', 'asc'],
    ['date_desc', 'desc'],
  ] as const)(
    'sorts %s by date_start with missing years last, drops q, and screens placeholder years with must_not',
    async (sort, order) => {
      const { body, result } = await run({ sort, query: 'harbor' });
      expect(body).not.toHaveProperty('q');
      expect(body.sort).toEqual([{ date_start: { order, missing: '_last' } }]);
      expect(body.query).toEqual({
        bool: {
          must: [{ simple_query_string: { query: 'harbor', default_operator: 'and' } }],
          must_not: PLACEHOLDER_START_SCREEN,
        },
      });
      expect(result.sort_applied).toBe(sort);
    },
  );

  it.each(['date_asc', 'date_desc'] as const)(
    'screens placeholder years for %s with no query, keeping every filter in bool.filter',
    async (sort) => {
      const bare = await run({ sort });
      expect(bare.body).not.toHaveProperty('q');
      expect(bare.body.query).toEqual({ bool: { must_not: PLACEHOLDER_START_SCREEN } });

      const filtered = await run({ sort, department: 'Prints and Drawings', year_from: 1800 });
      expect(filtered.body.query).toEqual({
        bool: {
          filter: [
            {
              term: {
                'department_title.keyword': {
                  value: 'Prints and Drawings',
                  case_insensitive: true,
                },
              },
            },
            { range: { date_end: { gte: 1800 } } },
            { range: { date_start: { gte: -8000 } } },
            { range: { date_end: { lte: 2100 } } },
          ],
          must_not: PLACEHOLDER_START_SCREEN,
        },
      });
    },
  );

  it('sends neither a sort nor the placeholder screen for relevance or popularity', async () => {
    for (const query of [undefined, 'harbor']) {
      const { body } = await run({ query, department: 'Prints and Drawings' });
      expect(body).not.toHaveProperty('sort');
      expect(JSON.stringify(body)).not.toContain('must_not');
    }
  });

  it.each([
    [{ acquired_from: 2020 }, { gte: 2020 }],
    [{ acquired_to: 1900 }, { lte: 1900 }],
    [
      { acquired_from: 1933, acquired_to: 1945 },
      { gte: 1933, lte: 1945 },
    ],
  ])('ranges fiscal_year for %j', async (acquired, bounds) => {
    const { body } = await run(acquired);
    expect(body.query).toEqual({ bool: { filter: [{ range: { fiscal_year: bounds } }] } });
  });

  describe('height and width filters', () => {
    const axisClause = (axis: 'height' | 'width', bounds: Record<string, number>) => ({
      bool: {
        should: [
          { range: { [`dimensions_detail.${axis}`]: bounds } },
          {
            bool: {
              must: [{ range: { 'dimensions_detail.diameter': bounds } }],
              must_not: [{ exists: { field: `dimensions_detail.${axis}` } }],
            },
          },
        ],
        minimum_should_match: 1,
      },
    });

    it.each([
      [{ height_from: 300 }, [axisClause('height', { gte: 300 })]],
      [{ height_to: 20 }, [axisClause('height', { lte: 20 })]],
      [{ height_from: 18, height_to: 22 }, [axisClause('height', { gte: 18, lte: 22 })]],
      [{ width_from: 500 }, [axisClause('width', { gte: 500 })]],
      [{ width_to: 150 }, [axisClause('width', { lte: 150 })]],
      [{ width_from: 100, width_to: 110 }, [axisClause('width', { gte: 100, lte: 110 })]],
      [
        { height_from: 100, height_to: 110, width_from: 100, width_to: 110 },
        [axisClause('height', { gte: 100, lte: 110 }), axisClause('width', { gte: 100, lte: 110 })],
      ],
    ])(
      'builds combined single-range clauses with diameter fallback for %j',
      async (size, expected) => {
        const { body } = await run(size);
        expect(body.query).toEqual({ bool: { filter: expected } });
      },
    );

    it('applies size filters alongside other filters, facets, and limit: 0', async () => {
      const { body } = await run({
        artwork_type: 'Painting',
        on_view_only: true,
        height_from: 300,
        limit: 0,
        facets: ['artwork_type'],
      });
      expect(body).toMatchObject({
        limit: 0,
        query: {
          bool: {
            filter: [
              {
                term: {
                  'artwork_type_title.keyword': { value: 'Painting', case_insensitive: true },
                },
              },
              axisClause('height', { gte: 300 }),
              { term: { is_on_view: true } },
            ],
          },
        },
        aggs: { artwork_type: { terms: { field: 'artwork_type_title.keyword', size: 15 } } },
      });
    });

    /**
     * Evaluates Elasticsearch's non-nested `object` array semantics on
     * `dimensions_detail` clauses: each sub-field flattens to the array of
     * non-null numbers across measurements, and a single `range` checks that
     * one number satisfies both `gte` and `lte` simultaneously.
     */
    const evalDimClause = (
      clause: unknown,
      details: readonly Record<string, number | null | undefined>[] | null | undefined,
    ): boolean => {
      const fieldValues = (field: string): number[] => {
        const key = field.replace(/^dimensions_detail\./, '');
        return (details ?? []).flatMap((entry) =>
          typeof entry[key] === 'number' ? [entry[key]] : [],
        );
      };
      const entries = Object.entries(clause as Record<string, unknown>);
      const [kind, spec] = entries[0] ?? [];
      if (entries.length !== 1 || !spec || typeof spec !== 'object') {
        throw new Error(`Unsupported clause ${JSON.stringify(clause)}`);
      }
      if (kind === 'exists') {
        const { field } = spec as { field: string };
        return fieldValues(field).length > 0;
      }
      if (kind === 'range') {
        const rangeEntries = Object.entries(spec as Record<string, { gte?: number; lte?: number }>);
        const entry = rangeEntries[0];
        if (rangeEntries.length !== 1 || !entry) {
          throw new Error(`Unsupported range ${JSON.stringify(clause)}`);
        }
        const [field, bounds] = entry;
        return fieldValues(field).some(
          (value) =>
            (bounds.gte === undefined || value >= bounds.gte) &&
            (bounds.lte === undefined || value <= bounds.lte),
        );
      }
      if (kind === 'bool') {
        const {
          must,
          must_not: mustNot,
          should,
          minimum_should_match: minShould,
        } = spec as {
          must?: unknown[];
          must_not?: unknown[];
          should?: unknown[];
          minimum_should_match?: number;
        };
        if (must && !must.every((inner) => evalDimClause(inner, details))) return false;
        if (mustNot?.some((inner) => evalDimClause(inner, details))) return false;
        if (should) {
          const matched = should.filter((inner) => evalDimClause(inner, details)).length;
          const required = minShould ?? (must || mustNot ? 0 : 1);
          if (matched < required) return false;
        }
        return true;
      }
      throw new Error(`Unsupported clause ${JSON.stringify(clause)}`);
    };

    const RECORDS = [
      // 61616: unframed 15x24, framed 25x35 (multi-measurement rectangular work)
      {
        id: 61616,
        dimensions_detail: [
          { height: 15, width: 24, diameter: null },
          { height: 25, width: 35, diameter: null },
        ],
      },
      // 25743: round painting with diameter only (unframed 104, framed 127)
      {
        id: 25743,
        dimensions_detail: [
          { height: null, width: null, diameter: 104 },
          { height: null, width: null, diameter: 127 },
        ],
      },
      // 6581: plate with height 2, diameter 24, no width (3D vessel)
      { id: 6581, dimensions_detail: [{ height: 2, width: null, diameter: 24 }] },
      // 145316: work with explicit height, width, and diameter
      { id: 145316, dimensions_detail: [{ height: 40, width: 30, diameter: 20 }] },
      // 146989 / 999999: unstructured dimensions
      { id: 146989, dimensions_detail: [] },
      { id: 999999, dimensions_detail: null },
    ];

    const idsMatching = async (params: Parameters<typeof run>[0]) => {
      const query = (await run(params)).body.query as { bool?: { filter?: unknown[] } } | undefined;
      const filter = query?.bool?.filter ?? [];
      return RECORDS.filter((record) =>
        filter.every((clause) => evalDimClause(clause, record.dimensions_detail)),
      ).map(({ id }) => id);
    };

    it.each([
      [
        'height 18..22 excludes 61616 (15 and 25 must not combine across measurements)',
        { height_from: 18, height_to: 22 },
        [],
      ],
      [
        'height 100..110 + width 100..110 matches round work 25743 via diameter',
        { height_from: 100, height_to: 110, width_from: 100, width_to: 110 },
        [25743],
      ],
      [
        'height 20..30 matches 61616 (framed 25) and excludes vessel 6581 (height 2, diameter 24)',
        { height_from: 20, height_to: 30 },
        [61616],
      ],
      [
        'width 20..30 matches 61616 (24), plate 6581 via diameter fallback (24), and 145316 (30)',
        { width_from: 20, width_to: 30 },
        [61616, 6581, 145316],
      ],
      [
        'width 18..22 excludes 145316 whose width is 30 even though diameter is 20',
        { width_from: 18, width_to: 22 },
        [],
      ],
      [
        'height 14..16 + width 34..36 matches 61616 across unframed/framed measurements',
        { height_from: 14, height_to: 16, width_from: 34, width_to: 36 },
        [61616],
      ],
      ['unfiltered includes unstructured works', {}, [61616, 25743, 6581, 145316, 146989, 999999]],
    ] as const)('%s', async (_name, params, expectedIds) => {
      expect(await idsMatching(params)).toEqual(expectedIds);
    });
  });

  it('ANDs the fiscal_year range with the query, the year span, and every other filter', async () => {
    const { body } = await run({
      query: 'portrait',
      department: 'Prints and Drawings',
      year_to: 1945,
      acquired_from: 1933,
      public_domain_only: true,
    });
    expect(body.query).toEqual({
      bool: {
        must: [{ simple_query_string: { query: 'portrait', default_operator: 'and' } }],
        filter: [
          {
            term: {
              'department_title.keyword': { value: 'Prints and Drawings', case_insensitive: true },
            },
          },
          { range: { date_start: { lte: 1945 } } },
          { range: { date_start: { gte: -8000 } } },
          { range: { date_end: { lte: 2100 } } },
          { range: { fiscal_year: { gte: 1933 } } },
          { term: { is_public_domain: true } },
        ],
      },
    });
  });

  it.each([
    ['acquired_desc', 'desc'],
    ['acquired_asc', 'asc'],
  ] as const)(
    'sorts %s by fiscal_year with unrecorded years last, filtering nothing and dropping q',
    async (sort, order) => {
      const bare = await run({ sort });
      expect(bare.body).toEqual({
        sort: [{ fiscal_year: { order, missing: '_last' } }],
        page: 1,
        limit: 10,
        fields: expect.any(String),
        preference: SEARCH_PREFERENCE,
      });
      expect(bare.result.sort_applied).toBe(sort);

      const queried = await run({ sort, query: 'harbor', acquired_to: 1950 });
      expect(queried.body).not.toHaveProperty('q');
      expect(queried.body.sort).toEqual([{ fiscal_year: { order, missing: '_last' } }]);
      expect(queried.body.query).toEqual({
        bool: {
          must: [{ simple_query_string: { query: 'harbor', default_operator: 'and' } }],
          filter: [{ range: { fiscal_year: { lte: 1950 } } }],
        },
      });
      expect(queried.result.sort_applied).toBe(sort);
    },
  );

  it('adds the facet aggregations, keyed by facet name, with the artist facet bucketed on the id', async () => {
    const { body } = await run({ facets: ['department', 'artist', 'place_of_origin'] });
    expect(body.aggs).toEqual({
      department: { terms: { field: 'department_title.keyword', size: 15 } },
      artist: {
        terms: { field: 'artist_ids', size: 15 },
        aggs: { label: { top_hits: { size: 1, _source: ['artist_ids', 'artist_titles'] } } },
      },
      place_of_origin: { terms: { field: 'place_of_origin.keyword', size: 15 } },
    });
  });

  it.each([
    ['gallery', 'gallery_title.keyword'],
    ['material', 'material_titles.keyword'],
    ['technique', 'technique_titles.keyword'],
    ['theme', 'theme_titles.keyword'],
  ] as const)(
    'aggregates the %s facet as a top-15 terms count on %s, ANDed with the filters',
    async (facet, field) => {
      const { body, result } = await run(
        { artist_id: 35809, on_view_only: true, limit: 0, facets: [facet] },
        jsonResponder(
          searchEnvelope([], 29, {
            aggregations: {
              [facet]: {
                buckets: [
                  { key: 'Value A', doc_count: 18 },
                  { key: 'Value B', doc_count: 7 },
                ],
                sum_other_doc_count: 0,
              },
            },
          }),
        ),
      );
      expect(body.aggs).toEqual({ [facet]: { terms: { field, size: 15 } } });
      expect(body.query).toEqual({
        bool: { filter: [{ term: { artist_ids: 35809 } }, { term: { is_on_view: true } }] },
      });
      expect(result.facets).toEqual({
        [facet]: [
          { value: 'Value A', count: 18 },
          { value: 'Value B', count: 7 },
        ],
      });
    },
  );

  it('sends no aggs for an empty facet list and returns no facets key', async () => {
    const { body, result } = await run({ facets: [] });
    expect(body).not.toHaveProperty('aggs');
    expect(result).not.toHaveProperty('facets');
  });

  it('keeps filtered counts-only totals and non-artist facets independent of labels', async () => {
    const { body, result } = await run(
      { artist_id: 30329, limit: 0, facets: ['artist', 'department'] },
      jsonResponder(
        searchEnvelope([], 37, {
          aggregations: {
            artist: {
              buckets: [{ key: 30329, doc_count: 37, label: { hits: { hits: [] } } }],
              sum_other_doc_count: 0,
            },
            department: {
              buckets: [{ key: 'Arts of the Americas', doc_count: 37 }],
              sum_other_doc_count: 0,
            },
          },
        }),
      ),
    );
    expect(body.query).toEqual({ bool: { filter: [{ term: { artist_ids: 30329 } }] } });
    expect(result.total).toBe(37);
    expect(result.artworks).toEqual([]);
    expect(result.facets).toEqual({
      artist: [{ artist_id: 30329, count: 37 }],
      department: [{ value: 'Arts of the Americas', count: 37 }],
    });
  });

  it('passes limit 0 through for a counts-only request', async () => {
    const { body, result } = await run(
      { limit: 0, facets: ['department'] },
      jsonResponder(
        aggregationEnvelope('department', [{ key: 'Prints and Drawings', doc_count: 7 }], 0, 42),
      ),
    );
    expect(body.limit).toBe(0);
    expect(result.artworks).toEqual([]);
    expect(result.total).toBe(42);
    expect(result.facets).toEqual({ department: [{ value: 'Prints and Drawings', count: 7 }] });
  });

  it('parses facet buckets, stringifying keys and labelling artists from the top hit', async () => {
    const response = jsonResponder(
      searchEnvelope([], 0, {
        aggregations: {
          artwork_type: { buckets: [{ key: 42, doc_count: 3 }], sum_other_doc_count: 0 },
          artist: {
            buckets: [
              {
                key: 900,
                doc_count: 5,
                label: {
                  hits: {
                    hits: [
                      {
                        _source: {
                          artist_ids: [899, 900],
                          artist_titles: ['Other', 'Test Artist'],
                        },
                      },
                    ],
                  },
                },
              },
              {
                key: '901',
                doc_count: 2,
                label: { hits: { hits: [{ _source: { artist_title: null } }] } },
              },
              { key: 902, doc_count: 1, label: { hits: { hits: [] } } },
              { key: 903, doc_count: 1, label: { hits: { hits: [{ _source: null }] } } },
            ],
            sum_other_doc_count: 0,
          },
        },
      }),
    );
    const { result } = await run({ facets: ['artwork_type', 'artist'] }, response);
    expect(result.facets?.artwork_type).toEqual([{ value: '42', count: 3 }]);
    expect(result.facets?.artist).toEqual([
      { artist_id: 900, count: 5, name: 'Test Artist' },
      { artist_id: 901, count: 2 },
      { artist_id: 902, count: 1 },
      { artist_id: 903, count: 1 },
    ]);
  });

  it('returns an empty list for a requested facet with no buckets', async () => {
    const { result } = await run({ facets: ['style', 'artist'] });
    expect(result.facets).toEqual({ style: [], artist: [] });
  });

  it('fails a response missing a requested facet rather than reporting it empty', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          searchEnvelope([], 0, {
            aggregations: { artist: { buckets: [], sum_other_doc_count: 0 } },
          }),
        ),
      ),
    );
    const error = await rejection(
      service.searchArtworks(artworkParams({ facets: ['style', 'artist'] }), ctx),
    );
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });

  it.each([
    [[null, 30329], ['Other', 'Lambayeque'], 'Lambayeque'],
    [[29992, 30329], [null, 'Lambayeque'], 'Lambayeque'],
    [[30329, 29992], ['Lambayeque', 'Chimú'], 'Lambayeque'],
    [[29992, 30329], ['Chimú'], undefined],
    [[29992], ['Chimú'], undefined],
    [[30329], [42], undefined],
    [[30329], [' '], undefined],
    [null, ['Chimú'], undefined],
  ])(
    'pairs artist facet labels at raw source indices: %j / %j',
    async (artist_ids, artist_titles, name) => {
      const { result } = await run(
        { facets: ['artist'] },
        jsonResponder(
          searchEnvelope([], 37, {
            aggregations: {
              artist: {
                buckets: [
                  {
                    key: 30329,
                    doc_count: 37,
                    label: {
                      hits: {
                        hits: [{ _source: { artist_ids, artist_titles, artist_title: 'Chimú' } }],
                      },
                    },
                  },
                ],
                sum_other_doc_count: 0,
              },
            },
          }),
        ),
      );
      expect(result.facets?.artist).toEqual([
        { artist_id: 30329, count: 37, ...(name === undefined ? {} : { name }) },
      ]);
    },
  );

  it('reads total from pagination, never from the row count', async () => {
    const withTotal = await run({}, jsonResponder(searchEnvelope([artworkRecord(1)], 5000)));
    expect(withTotal.result.total).toBe(5000);
    const { service } = createTestService(
      scriptedFetch(jsonResponder(envelope([artworkRecord(1), artworkRecord(2)]))),
    );
    const error = await rejection(service.searchArtworks(artworkParams(), ctx));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });

  it('returns the upstream license text verbatim, or empty when absent', async () => {
    const withLicense = await run({}, jsonResponder(searchEnvelope([artworkRecord(1)])));
    expect(withLicense.result.license_text).toBe(ARTWORK_LICENSE);
    const without = await run(
      {},
      jsonResponder(searchEnvelope([artworkRecord(1)], 1, { license: null })),
    );
    expect(without.result.license_text).toBe('');
  });

  it('fails a page with a record that has no integer id rather than skipping the record', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(searchEnvelope([artworkRecord(1), { title: 'no id' }, artworkRecord(3)], 3)),
      ),
    );
    const error = await rejection(service.searchArtworks(artworkParams(), ctx));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });

  describe('normalization', () => {
    const one = async (
      record: Record<string, unknown>,
      envelopeOptions?: Parameters<typeof searchEnvelope>[2],
    ) =>
      (await run({}, jsonResponder(searchEnvelope([record], 1, envelopeOptions)))).result
        .artworks[0];

    it('maps a full record', async () => {
      const artwork = await one(
        artworkRecord(7, { gallery_title: 'Gallery 240', is_on_view: true, fiscal_year: 1901 }),
      );
      expect(artwork).toEqual({
        id: 7,
        title: 'Synthetic Work 7',
        main_reference_number: '7.1900',
        acquisition_fiscal_year: 1901,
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
        is_on_view: true,
        gallery: 'Gallery 240',
        image: {
          url: `${IIIF_URL}/${IMAGE_ID}/full/843,/0/default.jpg`,
          url_large: `${IIIF_URL}/${IMAGE_ID}/full/1686,/0/default.jpg`,
          iiif_info_url: `${IIIF_URL}/${IMAGE_ID}/info.json`,
          alt_text: 'A synthetic landscape',
          width: 3000,
          height: 2400,
          rights: 'public_domain',
        },
        web_url: 'https://www.artic.edu/artworks/7',
      });
    });

    it('sizes the image URLs by the thumbnail width, the source width', async () => {
      const artwork = await one(artworkRecord(4, { thumbnail: { width: 557, height: 768 } }));
      expect(artwork?.image).toEqual({
        url: `${IIIF_URL}/${IMAGE_ID}/full/557,/0/default.jpg`,
        iiif_info_url: `${IIIF_URL}/${IMAGE_ID}/info.json`,
        width: 557,
        height: 768,
        rights: 'public_domain',
      });
    });

    it('fabricates nothing for a record with only an id', async () => {
      const artwork = await one(sparseArtworkRecord(9));
      expect(artwork).toEqual({
        id: 9,
        title: '',
        main_reference_number: '',
        is_public_domain: false,
        is_on_view: false,
        web_url: 'https://www.artic.edu/artworks/9',
      });
    });

    it.each([
      [1942, 1942],
      [2027, 2027],
      [null, undefined],
      ['1942', undefined],
      [1942.5, undefined],
    ])('reads fiscal_year %j as acquisition_fiscal_year %j', async (fiscal_year, expected) => {
      const artwork = await one(artworkRecord(111628, { fiscal_year }));
      if (expected === undefined) expect(artwork).not.toHaveProperty('acquisition_fiscal_year');
      else expect(artwork?.acquisition_fiscal_year).toBe(expected);
    });

    it.each([
      ['1942.51', '1942.51'],
      ['', ''],
      ['   ', ''],
      [null, ''],
    ])('keeps main_reference_number %j as %j', async (main_reference_number, expected) => {
      const artwork = await one(artworkRecord(111628, { main_reference_number }));
      expect(artwork?.main_reference_number).toBe(expected);
    });

    it('treats null and empty strings as absent', async () => {
      const artwork = await one(
        artworkRecord(1, {
          artist_display: '',
          artist_id: null,
          date_display: '  ',
          medium_display: null,
          dimensions: '  ',
          place_of_origin: '',
          gallery_title: '',
          image_id: '',
          thumbnail: null,
          is_public_domain: null,
          is_on_view: null,
        }),
      );
      for (const key of [
        'artist_display',
        'artist_id',
        'date_display',
        'medium',
        'dimensions',
        'place_of_origin',
        'gallery',
        'image',
      ]) {
        expect(artwork).not.toHaveProperty(key);
      }
      expect(artwork).toMatchObject({ is_public_domain: false, is_on_view: false });
    });

    it('screens placeholder years out while keeping date_display', async () => {
      const artwork = await one(placeholderYearArtworkRecord(3));
      expect(artwork).not.toHaveProperty('date_start');
      expect(artwork).not.toHaveProperty('date_end');
      expect(artwork?.date_display).toBe('Dates unknown');
    });

    it('keeps the in-range end of a half-placeholder span', async () => {
      const artwork = await one(artworkRecord(3, { date_start: -1_824_528_578, date_end: 1900 }));
      expect(artwork).not.toHaveProperty('date_start');
      expect(artwork?.date_end).toBe(1900);
    });

    it('keeps BCE years', async () => {
      const artwork = await one(artworkRecord(3, { date_start: -924, date_end: -900 }));
      expect(artwork).toMatchObject({ date_start: -924, date_end: -900 });
    });

    it('gives an in-copyright image the display URL only', async () => {
      const artwork = await one(inCopyrightArtworkRecord(4));
      expect(artwork?.image).toMatchObject({ rights: 'in_copyright' });
      expect(artwork?.image).not.toHaveProperty('url_large');
      expect(artwork?.is_public_domain).toBe(false);
    });

    it('treats a public-domain flag that is not exactly true as in copyright', async () => {
      const artwork = await one(artworkRecord(4, { is_public_domain: 'true' }));
      expect(artwork?.is_public_domain).toBe(false);
      expect(artwork?.image).toMatchObject({ rights: 'in_copyright' });
    });

    it('never carries the lqip thumbnail', async () => {
      const artwork = await one(artworkRecord(4));
      expect(JSON.stringify(artwork)).not.toContain('lqip');
      expect(JSON.stringify(artwork)).not.toContain('data:image');
    });

    it('reads the IIIF base from the envelope config, with a fallback when it is missing', async () => {
      const custom = await one(artworkRecord(1), { iiifUrl: 'https://www.artic.edu/iiif/3' });
      expect(custom?.image?.url).toBe(
        `https://www.artic.edu/iiif/3/${IMAGE_ID}/full/843,/0/default.jpg`,
      );
      for (const iiifUrl of [null, '']) {
        const fallback = await one(artworkRecord(1), { iiifUrl });
        expect(fallback?.image?.url).toBe(`${IIIF_URL}/${IMAGE_ID}/full/843,/0/default.jpg`);
      }
    });

    it.each(['javascript:alert(1)', 'http://www.artic.edu/iiif/2', 'https://iiif.example.test/2'])(
      'builds image URLs on the built-in base when the envelope reports %s',
      async (iiifUrl) => {
        const artwork = await one(artworkRecord(1), { iiifUrl });
        expect(artwork?.image).toMatchObject({
          url: `${IIIF_URL}/${IMAGE_ID}/full/843,/0/default.jpg`,
          iiif_info_url: `${IIIF_URL}/${IMAGE_ID}/info.json`,
        });
      },
    );

    it('omits the image when the image id is not uuid-shaped', async () => {
      for (const image_id of ['../x?y', 'abc', `${IMAGE_ID}/../../x`]) {
        const artwork = await one(artworkRecord(1, { image_id }));
        expect(artwork).not.toHaveProperty('image');
      }
    });

    it('converts markup in titles and flattens line breaks there', async () => {
      const artwork = await one(
        artworkRecord(1, { title: 'The <em>Great</em>\r\nVoyage &amp; Return' }),
      );
      expect(artwork?.title).toBe('The Great Voyage & Return');
    });

    it('keeps other upstream text exactly as received, line breaks included', async () => {
      const display = 'Test Artist\r\nFrench, 1840-1900\r\n[bracketed] <tagged>';
      const dims = 'Center panel: 89.5 × 109.2 cm\nTwo side panels: 91.4 × 19.7 cm &amp; frame';
      const artwork = await one(artworkRecord(1, { artist_display: display, dimensions: dims }));
      expect(artwork?.artist_display).toBe(display);
      expect(artwork?.dimensions).toBe(dims);
    });
  });
});

// --- getArtworks -----------------------------------------------------------------------------------------

describe('AicService.getArtworks', () => {
  const ctx = makeCtx();

  it('requests ids as a comma list in request order with the detail field allowlist', async () => {
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(envelope([]))));
    await service.getArtworks([30, 10, 20], [], ctx);
    const url = urlOfCall(fetch);
    expect(new URL(url).pathname).toBe('/api/v1/artworks');
    expect(queryParam(url, 'ids')).toBe('30,10,20');
    const fields = (queryParam(url, 'fields') ?? '').split(',');
    expect(fields).toEqual(
      expect.arrayContaining([
        'id',
        'title',
        'sound_ids',
        'artist_ids',
        'thumbnail',
        'on_loan_display',
        'main_reference_number',
        'fiscal_year',
      ]),
    );
    expect(fields).not.toContain('description');
    expect(fields).not.toContain('provenance_text');
  });

  it('adds section fields in canonical order whatever order the caller named them', async () => {
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(envelope([]))));
    await service.getArtworks(
      [1],
      ['catalogue', 'publication_history', 'exhibition_history', 'provenance', 'description'],
      ctx,
    );
    const fields = (queryParam(urlOfCall(fetch), 'fields') ?? '').split(',');
    expect(fields.slice(-6)).toEqual([
      'description',
      'short_description',
      'provenance_text',
      'exhibition_history',
      'publication_history',
      'catalogue_display',
    ]);
  });

  it('adds only the requested sections', async () => {
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(envelope([]))));
    await service.getArtworks([1], ['provenance'], ctx);
    const fields = (queryParam(urlOfCall(fetch), 'fields') ?? '').split(',');
    expect(fields).toContain('provenance_text');
    expect(fields).not.toContain('description');
    expect(fields).not.toContain('catalogue_display');
  });

  it('reorders records to request order and reports missing ids in request order', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(envelope([artworkRecord(20), artworkRecord(10), artworkRecord(40)])),
      ),
    );
    const result = await service.getArtworks([40, 30, 10, 50, 20], [], ctx);
    expect(result.entries.map((e) => e.detail.id)).toEqual([40, 10, 20]);
    expect(result.missing_ids).toEqual([30, 50]);
  });

  it('reports every id as missing when the API returns none', async () => {
    const { service } = createTestService(scriptedFetch(jsonResponder(envelope([]))));
    const result = await service.getArtworks([5, 6], [], ctx);
    expect(result.entries).toEqual([]);
    expect(result.missing_ids).toEqual([5, 6]);
  });

  it('ignores records the API returned that were not requested', async () => {
    const { service } = createTestService(
      scriptedFetch(jsonResponder(envelope([artworkRecord(1), artworkRecord(99)]))),
    );
    const result = await service.getArtworks([1], [], ctx);
    expect(result.entries.map((e) => e.detail.id)).toEqual([1]);
    expect(result.missing_ids).toEqual([]);
  });

  it('fails a listing whose record has no integer id rather than reporting the id missing', async () => {
    const { service } = createTestService(
      scriptedFetch(jsonResponder(envelope([{ id: '1', title: 'x' }]))),
    );
    const error = await rejection(service.getArtworks([1], [], ctx));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });

  it('carries the sound ids beside each record and drops non-string and blank ones', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          envelope([
            artworkRecord(1, { sound_ids: [soundUuid(1), '', null, 5, soundUuid(2)] }),
            artworkRecord(2, { sound_ids: null }),
            artworkRecord(3),
          ]),
        ),
      ),
    );
    const { entries } = await service.getArtworks([1, 2, 3], [], ctx);
    expect(entries.map((e) => e.sound_ids)).toEqual([[soundUuid(1), soundUuid(2)], [], []]);
  });

  it('carries the section ids beside each record, keeping safe integers past 2^32 and nothing else', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          envelope([
            artworkRecord(1, {
              section_ids: [421375, 36741370056, '520264', null, 1.5, 2 ** 53, 2 ** 53 - 1],
            }),
            artworkRecord(2, { section_ids: null }),
            artworkRecord(3, { section_ids: 421375 }),
            sparseArtworkRecord(4),
          ]),
        ),
      ),
    );
    const { entries } = await service.getArtworks([1, 2, 3, 4], [], ctx);
    expect(entries.map((e) => e.section_ids)).toEqual([
      [421375, 36741370056, 9007199254740991],
      [],
      [],
      [],
    ]);
  });

  it('carries the text ids beside each record and drops non-string and blank ones', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          envelope([
            artworkRecord(1, { text_ids: [textUuid(1), '', null, 5, textUuid(2)] }),
            artworkRecord(2, { text_ids: null }),
            sparseArtworkRecord(3),
          ]),
        ),
      ),
    );
    const { entries } = await service.getArtworks([1, 2, 3], [], ctx);
    expect(entries.map((e) => e.text_ids)).toEqual([[textUuid(1), textUuid(2)], [], []]);
  });

  it('requests the section and text ids whatever sections are named, and keeps them off the record', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(
        jsonResponder(envelope([artworkRecord(1, { section_ids: [7], text_ids: [textUuid(1)] })])),
      ),
    );
    const { entries } = await service.getArtworks([1], [], ctx);
    expect((queryParam(urlOfCall(fetch), 'fields') ?? '').split(',').slice(-3)).toEqual([
      'sound_ids',
      'section_ids',
      'text_ids',
    ]);
    expect(entries[0]?.detail).not.toHaveProperty('section_ids');
    expect(entries[0]?.detail).not.toHaveProperty('text_ids');
  });

  it('returns the license text of the batch', async () => {
    const { service } = createTestService(
      scriptedFetch(jsonResponder(envelope([artworkRecord(1)]))),
    );
    expect((await service.getArtworks([1], [], ctx)).license_text).toBe(ARTWORK_LICENSE);
  });

  it('carries each entry its uuid-shaped alternate image ids in record order, and the batch its IIIF base', async () => {
    const second = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          envelope(
            [
              artworkRecord(1, { alt_image_ids: [second, '../x?y', ALT_IMAGE_ID] }),
              artworkRecord(2, { alt_image_ids: null }),
            ],
            { iiifUrl: 'https://www.artic.edu/iiif/3' },
          ),
        ),
      ),
    );
    const result = await service.getArtworks([1, 2], [], ctx);
    expect(result.entries.map((entry) => entry.alt_image_ids)).toEqual([
      [second, ALT_IMAGE_ID],
      [],
    ]);
    expect(result.iiif_url).toBe('https://www.artic.edu/iiif/3');
    expect(result.entries[0]?.detail).not.toHaveProperty('alt_image_ids');
  });

  describe('detail normalization', () => {
    const detail = async (record: Record<string, unknown>) => {
      const { service } = createTestService(scriptedFetch(jsonResponder(envelope([record]))));
      return (await service.getArtworks([record.id as number], [], ctx)).entries[0]?.detail;
    };

    it('maps a populated record, converting HTML text fields and building URLs', async () => {
      const result = await detail(
        artworkRecord(1, {
          alt_titles: ['Alt <em>One</em>', '', 'Alt Two'],
          date_qualifier_title: 'circa',
          inscriptions: 'Signed lower right',
          copyright_notice: null,
          edition: 'Edition 3 of 10',
          dimensions: '10 x 10 cm',
          on_loan_display: 'On loan from a synthetic lender',
          artist_ids: [900, 901],
          style_titles: ['Impressionism', 'Post-Impressionism', ''],
          subject_titles: ['landscape'],
          material_titles: ['oil paint', 'canvas'],
          technique_titles: ['impasto'],
          theme_titles: ['nature'],
          alt_image_ids: [ALT_IMAGE_ID],
          description: '<p>A <em>synthetic</em> description.</p><p>Second.</p>',
          short_description: '<p>Short.</p>',
          provenance_text: 'Owner A, 1900;\n\nOwner B, 1950.',
          exhibition_history: 'Show A, 1950',
          publication_history: 'Book A, 1960',
          catalogue_display: '<p>Cat. no. 5</p>',
          fiscal_year: 1964,
        }),
      );
      expect(result).toMatchObject({
        id: 1,
        main_reference_number: '1.1900',
        acquisition_fiscal_year: 1964,
        alt_titles: ['Alt One', 'Alt Two'],
        date_qualifier: 'circa',
        inscriptions: 'Signed lower right',
        edition: 'Edition 3 of 10',
        dimensions: '10 x 10 cm',
        credit_line: 'Gift of a synthetic donor',
        classification: 'oil on canvas',
        style: 'Impressionism',
        on_loan: 'On loan from a synthetic lender',
        artist_ids: [900, 901],
        styles: ['Impressionism', 'Post-Impressionism'],
        subjects: ['landscape'],
        materials: ['oil paint', 'canvas'],
        techniques: ['impasto'],
        themes: ['nature'],
        description: 'A synthetic description.\n\nSecond.',
        short_description: 'Short.',
        provenance: 'Owner A, 1900;\n\nOwner B, 1950.',
        exhibition_history: 'Show A, 1950',
        publication_history: 'Book A, 1960',
        catalogue: 'Cat. no. 5',
        manifest_url: 'https://api.artic.edu/api/v1/artworks/1/manifest.json',
        alt_images: [
          {
            url: `${IIIF_URL}/${ALT_IMAGE_ID}/full/843,/0/default.jpg`,
            iiif_info_url: `${IIIF_URL}/${ALT_IMAGE_ID}/info.json`,
          },
        ],
      });
      expect(result).not.toHaveProperty('copyright_notice');
      expect(result).not.toHaveProperty('sound_ids');
    });

    it('converts markup in provenance, on_loan, and inscriptions to plain text', async () => {
      const result = await detail(
        artworkRecord(83905, {
          provenance_text:
            'Ivan Albright, from 1941 to 1955; partially exchanged for <a href="https://www.artic.edu/artworks/9535"><em>Heavy the Oar to Him Who Is Tired, Heavy the Coat, Heavy the Sea</em></a> (then 1949.961, now 1959.12), and sold to the Art Institute of Chicago, 1955.',
          on_loan_display:
            "<p>On loan to Musée d'art moderne de la ville de Paris in Paris for <i>Kerry James Marshall</i></p>",
          inscriptions: 'Signed lower right: Ivan Albright\n<p>\nDated lower left: 1974',
        }),
      );
      expect(result).toMatchObject({
        provenance:
          'Ivan Albright, from 1941 to 1955; partially exchanged for Heavy the Oar to Him Who Is Tired, Heavy the Coat, Heavy the Sea (https://www.artic.edu/artworks/9535) (then 1949.961, now 1959.12), and sold to the Art Institute of Chicago, 1955.',
        on_loan:
          "On loan to Musée d'art moderne de la ville de Paris in Paris for Kerry James Marshall",
        inscriptions: 'Signed lower right: Ivan Albright\n\nDated lower left: 1974',
      });
    });

    it('keeps single line breaks in inscriptions and folds them in provenance and on_loan', async () => {
      const result = await detail(
        artworkRecord(1, {
          inscriptions: 'Signed lower right\nDated 1974',
          provenance_text: 'Owner A, 1900;\nOwner B, 1950;\n\nOwner C, 1990.',
          on_loan_display: 'On loan\nto a synthetic museum',
        }),
      );
      expect(result).toMatchObject({
        inscriptions: 'Signed lower right\nDated 1974',
        provenance: 'Owner A, 1900; Owner B, 1950;\n\nOwner C, 1990.',
        on_loan: 'On loan to a synthetic museum',
      });
    });

    it('keeps a provenance anchor with an unsafe or malformed href as visible text only', async () => {
      const result = await detail(
        artworkRecord(1, {
          provenance_text:
            'Sold to <a href="javascript:alert(1)">Dealer A</a>; then <a href="https://x.test/&#10;b">Dealer B</a>.',
        }),
      );
      expect(result?.provenance).toBe('Sold to Dealer A; then Dealer B.');
    });

    it('drops provenance, on_loan, and inscriptions that are only markup', async () => {
      const result = await detail(
        artworkRecord(1, {
          provenance_text: '<p></p>',
          on_loan_display: '<p> </p>',
          inscriptions: '<br>',
        }),
      );
      expect(result).not.toHaveProperty('provenance');
      expect(result).not.toHaveProperty('on_loan');
      expect(result).not.toHaveProperty('inscriptions');
    });

    it('keeps plain-text fields exactly as received, line breaks and entity-like text included', async () => {
      const result = await detail(
        artworkRecord(1, {
          artist_display: 'Test Artist\nFrench, 1840-1900',
          dimensions: '10 × 20 cm\n(4 &amp; 8 in.)',
          credit_line: 'Gift of A &amp; B <em>Fund</em>',
          medium_display: 'Oil on canvas\nwith gilt',
          style_titles: ['Art &amp; Craft'],
          subject_titles: ['a <b> tag'],
        }),
      );
      expect(result).toMatchObject({
        artist_display: 'Test Artist\nFrench, 1840-1900',
        dimensions: '10 × 20 cm\n(4 &amp; 8 in.)',
        credit_line: 'Gift of A &amp; B <em>Fund</em>',
        medium: 'Oil on canvas\nwith gilt',
        styles: ['Art &amp; Craft'],
        subjects: ['a <b> tag'],
      });
    });

    it('returns empty arrays and no optional keys for a record with only an id', async () => {
      const result = await detail(sparseArtworkRecord(8));
      expect(result).toEqual({
        id: 8,
        title: '',
        is_public_domain: false,
        is_on_view: false,
        web_url: 'https://www.artic.edu/artworks/8',
        main_reference_number: '',
        artist_ids: [],
        styles: [],
        subjects: [],
        materials: [],
        techniques: [],
        themes: [],
      });
    });

    it('offers a manifest only for public-domain works', async () => {
      expect(await detail(artworkRecord(1, { is_public_domain: true }))).toHaveProperty(
        'manifest_url',
      );
      expect(await detail(inCopyrightArtworkRecord(2))).not.toHaveProperty('manifest_url');
    });

    it('maps an empty date qualifier to absent', async () => {
      expect(await detail(artworkRecord(1, { date_qualifier_title: '' }))).not.toHaveProperty(
        'date_qualifier',
      );
    });

    it('drops a description that is only markup', async () => {
      const result = await detail(
        artworkRecord(1, { description: '<p> </p><br/>', short_description: '&nbsp;' }),
      );
      expect(result).not.toHaveProperty('description');
      expect(result).not.toHaveProperty('short_description');
    });

    it('omits alt_images and alt_titles when none are present', async () => {
      const result = await detail(artworkRecord(1, { alt_image_ids: [], alt_titles: [] }));
      expect(result).not.toHaveProperty('alt_images');
      expect(result).not.toHaveProperty('alt_titles');
    });

    it('keeps only the uuid-shaped alternate image ids', async () => {
      const result = await detail(
        artworkRecord(1, { alt_image_ids: ['../x?y', ALT_IMAGE_ID, 'abc'] }),
      );
      expect(result?.alt_images).toEqual([
        {
          url: `${IIIF_URL}/${ALT_IMAGE_ID}/full/843,/0/default.jpg`,
          url_large: `${IIIF_URL}/${ALT_IMAGE_ID}/full/1686,/0/default.jpg`,
          iiif_info_url: `${IIIF_URL}/${ALT_IMAGE_ID}/info.json`,
        },
      ]);
      const none = await detail(artworkRecord(1, { alt_image_ids: ['../x?y'] }));
      expect(none).not.toHaveProperty('alt_images');
    });

    it.each([
      ['a public-domain work with a primary image', true, IMAGE_ID],
      ['a public-domain work with alternates only', true, null],
      ['an in-copyright work with a primary image', false, IMAGE_ID],
      ['an in-copyright work with alternates only', false, null],
    ])(
      'gives alternates the 1686 px URL only when public domain, as the primary image: %s',
      async (_name, isPublicDomain, imageId) => {
        const second = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
        const result = await detail(
          artworkRecord(1, {
            is_public_domain: isPublicDomain,
            image_id: imageId,
            alt_image_ids: [ALT_IMAGE_ID, second],
          }),
        );
        expect(result?.alt_images).toEqual(
          [ALT_IMAGE_ID, second].map((id) => ({
            url: `${IIIF_URL}/${id}/full/843,/0/default.jpg`,
            ...(isPublicDomain && { url_large: `${IIIF_URL}/${id}/full/1686,/0/default.jpg` }),
            iiif_info_url: `${IIIF_URL}/${id}/info.json`,
          })),
        );
        // The primary image is never filled from an alternate.
        if (imageId === null) expect(result).not.toHaveProperty('image');
        else expect(result?.image?.url).toBe(`${IIIF_URL}/${IMAGE_ID}/full/843,/0/default.jpg`);
      },
    );
  });
});

// --- getSounds ---------------------------------------------------------------------------------------------

describe('AicService.getSounds', () => {
  const ctx = makeCtx();

  it('searches for the uuids by an id terms filter, sized to the list, with the sound fields', async () => {
    const { service, fetch } = createTestService(scriptedFetch(jsonResponder(envelope([]))));
    await service.getSounds([soundUuid(2), soundUuid(1)], ctx);
    const sent = searchCallOf(fetch);
    expect(new URL(sent.url).pathname).toBe('/api/v1/sounds/search');
    expect(sent.method).toBe('GET');
    expect(sent.body).toEqual({
      query: { bool: { filter: [{ terms: { id: [soundUuid(2), soundUuid(1)] } }] } },
      limit: 2,
      fields: 'id,title,type,content',
      preference: SEARCH_PREFERENCE,
    });
  });

  it('posts 100 uuids past the GET limit the ids= listing stops at, and returns every asset in request order', async () => {
    const ids = Array.from({ length: 100 }, (_, index) => soundUuid(index + 1));
    const { service, fetch } = createTestService(
      scriptedFetch(
        behindFirewall(jsonResponder(envelope([...ids].reverse().map((id) => soundRecord(id))))),
      ),
    );
    const result = await service.getSounds(ids, ctx);
    expect(result.sounds.map((sound) => sound.id)).toEqual(ids);
    const sent = searchCallOf(fetch);
    expect(sent.method).toBe('POST');
    expect(sent.body).toMatchObject({
      query: { bool: { filter: [{ terms: { id: ids } }] } },
      limit: 100,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reorders to request order and drops unknown uuids without reporting them', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          envelope([soundRecord(soundUuid(3)), soundRecord(soundUuid(1))], { license: 'CC0' }),
        ),
      ),
    );
    const result = await service.getSounds([soundUuid(1), soundUuid(2), soundUuid(3)], ctx);
    expect(result.sounds.map((s) => s.id)).toEqual([soundUuid(1), soundUuid(3)]);
    expect(result.license_text).toBe('CC0');
  });

  it('drops assets with no content URL', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          envelope([
            soundRecord(soundUuid(1), { content: null }),
            soundRecord(soundUuid(2), { content: '  ' }),
            soundRecord(soundUuid(3)),
          ]),
        ),
      ),
    );
    const result = await service.getSounds([soundUuid(1), soundUuid(2), soundUuid(3)], ctx);
    expect(result.sounds.map((s) => s.id)).toEqual([soundUuid(3)]);
  });

  it('drops assets whose content URL is not http or https', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          envelope([
            soundRecord(soundUuid(1), { content: 'javascript:alert(1)' }),
            soundRecord(soundUuid(2), { content: 'data:audio/mpeg;base64,AAAA' }),
            soundRecord(soundUuid(3), { content: 'http://www.artic.edu/assets/3' }),
          ]),
        ),
      ),
    );
    const result = await service.getSounds([soundUuid(1), soundUuid(2), soundUuid(3)], ctx);
    expect(result.sounds.map((s) => [s.id, s.url])).toEqual([
      [soundUuid(3), 'http://www.artic.edu/assets/3'],
    ]);
  });

  it('converts markup in titles and omits an absent type', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          envelope([soundRecord(soundUuid(1), { title: 'Stop on <em>Light</em>', type: null })]),
        ),
      ),
    );
    const [sound] = (await service.getSounds([soundUuid(1)], ctx)).sounds;
    expect(sound).toEqual({
      id: soundUuid(1),
      title: 'Stop on Light',
      url: `https://www.artic.edu/assets/${soundUuid(1)}`,
    });
  });
});

// --- getSections -------------------------------------------------------------------------------------------

describe('AicService.getSections', () => {
  const ctx = makeCtx();
  const sections = async (ids: number[], data: unknown[], license: string | null = 'Notice') => {
    const { service } = createTestService(
      scriptedFetch(jsonResponder(searchEnvelope(data, data.length, { license }))),
    );
    return await service.getSections(ids, ctx);
  };

  it('searches for the ids by an id terms filter, sized to the list, without the section content', async () => {
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    await service.getSections([36741370056, 421375], ctx);
    const sent = searchCallOf(fetch);
    expect(new URL(sent.url).pathname).toBe('/api/v1/sections/search');
    expect(sent.method).toBe('GET');
    expect(sent.body).toEqual({
      query: { bool: { filter: [{ terms: { id: [36741370056, 421375] } }] } },
      limit: 2,
      fields: 'id,title,web_url,publication_title',
      preference: SEARCH_PREFERENCE,
    });
  });

  it('posts 100 ids too wide for one GET and returns every section in request order', async () => {
    const ids = idsOfWidth(16);
    const { service, fetch } = createTestService(
      scriptedFetch(
        behindFirewall(
          jsonResponder(searchEnvelope([...ids].reverse().map((id) => sectionRecord(id)))),
        ),
      ),
    );
    const result = await service.getSections(ids, ctx);
    expect(result.sections.map((section) => section.id)).toEqual(ids);
    const sent = searchCallOf(fetch);
    expect(sent.method).toBe('POST');
    expect(sent.body).toMatchObject({
      query: { bool: { filter: [{ terms: { id: ids } }] } },
      limit: 100,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns the link fields and the license, with non-breaking space runs folded to one space', async () => {
    const result = await sections(
      [520264],
      [
        {
          _score: 1,
          id: 520264,
          title: `Cat. 2 ${NBSP}Paris Street; Rainy Day, 1877`,
          web_url:
            'https://publications.artic.edu/caillebotte/reader/paintingsanddrawings/section/574',
          publication_title: `Caillebotte${NBSP}${NBSP}Paintings &amp; <em>Drawings</em>`,
          content: '<p>never requested</p>',
        },
      ],
    );
    expect(result).toEqual({
      license_text: 'Notice',
      sections: [
        {
          id: 520264,
          title: 'Cat. 2 Paris Street; Rainy Day, 1877',
          publication_title: 'Caillebotte Paintings & Drawings',
          web_url:
            'https://publications.artic.edu/caillebotte/reader/paintingsanddrawings/section/574',
        },
      ],
    });
  });

  it('reorders to request order and drops unknown ids and sections that were not asked for', async () => {
    const result = await sections(
      [3, 2, 36741370056],
      [sectionRecord(36741370056), sectionRecord(99), sectionRecord(3)],
    );
    expect(result.sections.map((section) => section.id)).toEqual([3, 36741370056]);
  });

  it('drops sections without an http(s) page', async () => {
    const result = await sections(
      [1, 2, 3, 4, 7],
      [
        sectionRecord(1, { web_url: null }),
        sectionRecord(2, { web_url: '  ' }),
        sectionRecord(3, { web_url: 'javascript:alert(1)' }),
        sectionRecord(4, { web_url: '/reader/section/4' }),
        sectionRecord(7, { web_url: 'http://publications.artic.edu/7' }),
      ],
    );
    expect(result.sections.map((section) => [section.id, section.web_url])).toEqual([
      [7, 'http://publications.artic.edu/7'],
    ]);
  });

  it('keeps a section that has a page but no title or publication, with empty strings', async () => {
    const result = await sections(
      [1, 2],
      [
        sectionRecord(1, { title: null, publication_title: undefined }),
        sectionRecord(2, { title: '<em> </em>', publication_title: NBSP }),
      ],
    );
    expect(result.sections.map((s) => [s.id, s.title, s.publication_title])).toEqual([
      [1, '', ''],
      [2, '', ''],
    ]);
  });

  it('reports an envelope without license text as an empty one', async () => {
    expect((await sections([1], [sectionRecord(1)], null)).license_text).toBe('');
  });
});

// --- getTexts ----------------------------------------------------------------------------------------------

describe('AicService.getTexts', () => {
  const ctx = makeCtx();
  const texts = async (ids: string[], data: unknown[]) => {
    const { service } = createTestService(
      scriptedFetch(jsonResponder(searchEnvelope(data, data.length, { license: 'CC0' }))),
    );
    return await service.getTexts(ids, ctx);
  };

  it('searches for the uuids by an id terms filter, sized to the list, with the asset fields', async () => {
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    await service.getTexts([textUuid(2), textUuid(1)], ctx);
    const sent = searchCallOf(fetch);
    expect(new URL(sent.url).pathname).toBe('/api/v1/texts/search');
    expect(sent.method).toBe('GET');
    expect(sent.body).toEqual({
      query: { bool: { filter: [{ terms: { id: [textUuid(2), textUuid(1)] } }] } },
      limit: 2,
      fields: 'id,title,type,content',
      preference: SEARCH_PREFERENCE,
    });
  });

  it('posts 100 uuids past the GET limit and returns every asset in request order', async () => {
    const ids = Array.from({ length: 100 }, (_, index) => textUuid(index + 1));
    const { service, fetch } = createTestService(
      scriptedFetch(
        behindFirewall(
          jsonResponder(searchEnvelope([...ids].reverse().map((id) => textRecord(id)))),
        ),
      ),
    );
    const result = await service.getTexts(ids, ctx);
    expect(result.texts.map((text) => text.id)).toEqual(ids);
    expect(searchCallOf(fetch)).toMatchObject({ method: 'POST', body: { limit: 100 } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reorders to request order, drops unknown uuids, and returns the license', async () => {
    const result = await texts(
      [textUuid(1), textUuid(2), textUuid(3)],
      [textRecord(textUuid(3)), textRecord(textUuid(1), { title: `Manual:${NBSP} <em>Art</em>` })],
    );
    expect(result).toEqual({
      license_text: 'CC0',
      texts: [
        {
          id: textUuid(1),
          title: 'Manual: Art',
          url: `https://www.artic.edu/assets/${textUuid(1)}`,
          type: 'text',
        },
        {
          id: textUuid(3),
          title: 'Synthetic text 0003',
          url: `https://www.artic.edu/assets/${textUuid(3)}`,
          type: 'text',
        },
      ],
    });
  });

  it('drops texts whose content is not an http(s) URL, such as prose', async () => {
    const result = await texts(
      [textUuid(1), textUuid(2), textUuid(3), textUuid(4)],
      [
        textRecord(textUuid(1), { content: 'A teaching text.' }),
        textRecord(textUuid(2), { content: null }),
        textRecord(textUuid(3), { content: 'javascript:alert(1)' }),
        textRecord(textUuid(4)),
      ],
    );
    expect(result.texts.map((text) => text.id)).toEqual([textUuid(4)]);
  });
});

// --- getImageWidths ----------------------------------------------------------------------------------------

describe('AicService.getImageWidths', () => {
  const ctx = makeCtx();

  it('searches /images for the uuids by an id terms filter, sized to the list, with the id and width fields', async () => {
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    await service.getImageWidths([imageUuid(2), imageUuid(1)], ctx);
    const sent = searchCallOf(fetch);
    expect(new URL(sent.url).pathname).toBe('/api/v1/images/search');
    expect(sent.method).toBe('GET');
    expect(sent.body).toEqual({
      query: { bool: { filter: [{ terms: { id: [imageUuid(2), imageUuid(1)] } }] } },
      limit: 2,
      fields: 'id,width',
      preference: SEARCH_PREFERENCE,
    });
  });

  it("posts 100 uuids past the GET limit, under the firewall's body limit, and returns every width in request order", async () => {
    const ids = Array.from({ length: 100 }, (_, index) => imageUuid(index + 1));
    const { service, fetch } = createTestService(
      scriptedFetch(
        behindFirewall(
          jsonResponder(searchEnvelope([...ids].reverse().map((id) => imageRecord(id, 900)))),
        ),
      ),
    );
    const result = await service.getImageWidths(ids, ctx);
    expect(result.images.map((image) => image.id)).toEqual(ids);
    const sent = searchCallOf(fetch);
    expect(sent.method).toBe('POST');
    expect(Buffer.byteLength(String(sent.init.body))).toBeLessThan(POST_BODY_LIMIT);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reorders to request order and drops unknown uuids', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          searchEnvelope([imageRecord(imageUuid(3), 16_657), imageRecord(imageUuid(1), 545)]),
        ),
      ),
    );
    const result = await service.getImageWidths([imageUuid(1), imageUuid(2), imageUuid(3)], ctx);
    expect(result.images).toEqual([
      { id: imageUuid(1), width: 545 },
      { id: imageUuid(3), width: 16_657 },
    ]);
  });

  it('drops an image whose width is not a positive integer, leaving its width unknown', async () => {
    const widths = [null, 0, -545, 545.5, '545', undefined];
    const ids = widths.map((_, index) => imageUuid(index + 1));
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          searchEnvelope([
            ...widths.map((width, index) => imageRecord(ids[index] as string, width)),
            imageRecord(imageUuid(9), 1),
          ]),
        ),
      ),
    );
    const result = await service.getImageWidths([...ids, imageUuid(9)], ctx);
    expect(result.images).toEqual([{ id: imageUuid(9), width: 1 }]);
  });
});

// --- Agents ----------------------------------------------------------------------------------------------------

describe('AicService agents', () => {
  const ctx = makeCtx();

  it.each(['query', 'ids'])(
    'requests and preserves numeric ULAN with sparse/malformed omission in %s mode',
    async (mode) => {
      const raw = [
        agentRecord(40610, { ulan_id: 500115588 }),
        ...[null, undefined, '500115588', 1.5, -1, 0, Number.MAX_SAFE_INTEGER + 1].map(
          (ulan_id, index) => agentRecord(index + 1, { ulan_id }),
        ),
      ];
      const { service, fetch } = createTestService(
        scriptedFetch(jsonResponder(searchEnvelope(raw))),
      );
      const result =
        mode === 'query'
          ? await service.searchAgents(
              { query: 'artist', artists_only: true, page: 1, limit: 10 },
              ctx,
            )
          : await service.getAgents(
              raw.map((record) => record.id as number),
              ctx,
            );
      const fields =
        mode === 'query'
          ? searchBodyOf(urlOfCall(fetch)).fields
          : queryParam(urlOfCall(fetch), 'fields');
      expect(String(fields).split(',')).toContain('ulan_id');
      expect(result.agents.map((agent) => agent.id)).toEqual(raw.map((record) => record.id));
      expect(result.agents[0]).toHaveProperty('ulan_id', 500115588);
      expect(result.agents.slice(1).every((agent) => !('ulan_id' in agent))).toBe(true);
    },
  );

  describe('searchAgents', () => {
    const run = async (
      params: Partial<
        Parameters<ReturnType<typeof createTestService>['service']['searchAgents']>[0]
      >,
      response = jsonResponder(searchEnvelope([], 0, { license: AGENT_LICENSE })),
    ) => {
      const test = createTestService(scriptedFetch(response));
      const result = await test.service.searchAgents(
        { query: 'monet', artists_only: true, limit: 10, page: 1, ...params },
        ctx,
      );
      return { result, body: searchBodyOf(urlOfCall(test.fetch)), url: urlOfCall(test.fetch) };
    };

    it('matches the query on name fields with AND semantics and filters to artists', async () => {
      const { body, url } = await run({});
      expect(new URL(url).pathname).toBe('/api/v1/agents/search');
      expect(body.q).toBe('monet');
      expect(body.query).toEqual({
        bool: {
          must: [
            {
              simple_query_string: {
                query: 'monet',
                fields: ['title', 'alt_titles', 'sort_title'],
                default_operator: 'and',
              },
            },
          ],
          filter: [{ term: { is_artist: true } }],
        },
      });
      expect(body.fields).toBe(
        'id,title,sort_title,alt_titles,is_artist,agent_type_title,birth_date,death_date,description,ulan_id',
      );
    });

    it('drops the artist filter when artists_only is false', async () => {
      const { body } = await run({ artists_only: false });
      expect((body.query as { bool: object }).bool).not.toHaveProperty('filter');
    });

    it.each([
      [{ born_from: 1800 }, { gte: 1800 }],
      [{ born_to: 1900 }, { lte: 1900 }],
      [
        { born_from: 1800, born_to: 1900 },
        { gte: 1800, lte: 1900 },
      ],
      [{ born_from: 0 }, { gte: 0 }],
    ])('builds the birth range for %j', async (born, range) => {
      const { body } = await run({ artists_only: false, ...born });
      expect((body.query as { bool: { filter: unknown[] } }).bool.filter).toEqual([
        { range: { birth_date: range } },
      ]);
    });

    it('maps agents, screening placeholder years and converting biography markup', async () => {
      const { result } = await run(
        {},
        jsonResponder(
          searchEnvelope(
            [
              agentRecord(1, {
                alt_titles: ['Alt', '', 'Other'],
                description: '<p>Painter of <em>light</em>.</p>',
                birth_date: -1_824_528_578,
                death_date: 1900,
              }),
              agentRecord(2, {
                is_artist: null,
                agent_type_title: '',
                sort_title: null,
                birth_date: null,
                death_date: null,
              }),
            ],
            2,
            { license: AGENT_LICENSE },
          ),
        ),
      );
      expect(result.total).toBe(2);
      expect(result.license_text).toBe(AGENT_LICENSE);
      expect(result.agents[0]).toEqual({
        id: 1,
        name: 'Synthetic Agent 1',
        sort_name: 'Agent, Synthetic 1',
        agent_type: 'Individual',
        death_year: 1900,
        biography: 'Painter of light.',
        alt_names: ['Alt', 'Other'],
        is_artist: true,
      });
      expect(result.agents[1]).toEqual({
        id: 2,
        name: 'Synthetic Agent 2',
        alt_names: [],
        is_artist: false,
      });
    });
  });

  describe('getAgents', () => {
    it('reorders to request order and reports missing ids', async () => {
      const { service, fetch } = createTestService(
        scriptedFetch(
          jsonResponder(envelope([agentRecord(3), agentRecord(1)], { license: AGENT_LICENSE })),
        ),
      );
      const result = await service.getAgents([1, 2, 3], ctx);
      expect(result.agents.map((a) => a.id)).toEqual([1, 3]);
      expect(result.missing_ids).toEqual([2]);
      expect(result.license_text).toBe(AGENT_LICENSE);
      expect(queryParam(urlOfCall(fetch), 'ids')).toBe('1,2,3');
      expect(new URL(urlOfCall(fetch)).pathname).toBe('/api/v1/agents');
    });

    it('sends the widest ids the tools accept, 100 of 16 digits, as one GET under the limit', async () => {
      const ids = Array.from({ length: 100 }, (_, index) => Number.MAX_SAFE_INTEGER - index);
      const { service, fetch } = createTestService(scriptedFetch(jsonResponder(envelope([]))));
      await service.getAgents(ids, ctx);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(queryStringBytes(urlOfCall(fetch))).toBe(2_008);
      expect(idsOf(urlOfCall(fetch))).toEqual(ids);
    });
  });

  describe('artistWorkStats', () => {
    const bucket = (key: number | string, count: number, sources: unknown[]) => ({
      key,
      doc_count: count,
      works: { hits: { hits: sources.map((_source) => ({ _source })) } },
    });

    it('asks for counts and boosted-first sample works in one aggregation', async () => {
      const { service, fetch } = createTestService(
        scriptedFetch(jsonResponder(aggregationEnvelope('by_artist', []))),
      );
      await service.artistWorkStats([5, 6, 7], ctx);
      expect(searchBodyOf(urlOfCall(fetch))).toEqual({
        limit: 0,
        query: { bool: { filter: [{ terms: { artist_ids: [5, 6, 7] } }] } },
        aggs: {
          by_artist: {
            terms: { field: 'artist_ids', include: [5, 6, 7], size: 3 },
            aggs: {
              works: {
                top_hits: {
                  size: 3,
                  sort: [{ is_boosted: { order: 'desc' } }],
                  _source: ['id', 'title', 'date_display'],
                },
              },
            },
          },
        },
        preference: SEARCH_PREFERENCE,
      });
    });

    it('gives every requested id an entry, counting 0 for an agent with no works', async () => {
      const { service } = createTestService(
        scriptedFetch(
          jsonResponder(
            aggregationEnvelope('by_artist', [
              bucket(5, 12, [
                { id: 100, title: 'First <em>Work</em>', date_display: '1890' },
                { id: 101, title: 'Second', date_display: '' },
              ]),
            ]),
          ),
        ),
      );
      const stats = await service.artistWorkStats([5, 6], ctx);
      expect([...stats.keys()]).toEqual([5, 6]);
      expect(stats.get(5)).toEqual({
        artwork_count: 12,
        sample_works: [
          { id: 100, title: 'First Work', date_display: '1890' },
          { id: 101, title: 'Second' },
        ],
      });
      expect(stats.get(6)).toEqual({ artwork_count: 0, sample_works: [] });
    });

    it('coerces string bucket keys and ignores buckets for ids that were not requested', async () => {
      const { service } = createTestService(
        scriptedFetch(
          jsonResponder(aggregationEnvelope('by_artist', [bucket('5', 3, []), bucket(99, 50, [])])),
        ),
      );
      const stats = await service.artistWorkStats([5], ctx);
      expect([...stats.keys()]).toEqual([5]);
      expect(stats.get(5)?.artwork_count).toBe(3);
    });

    it('drops top hits without an integer id or a source, and counts a bucket with no hits', async () => {
      const { service } = createTestService(
        scriptedFetch(
          jsonResponder(
            aggregationEnvelope('by_artist', [
              bucket(5, 2, [{ title: 'No id' }, undefined, null, { id: 8, title: 'Kept' }]),
              bucket(6, 4, []),
            ]),
          ),
        ),
      );
      const stats = await service.artistWorkStats([5, 6], ctx);
      expect(stats.get(5)?.sample_works).toEqual([{ id: 8, title: 'Kept' }]);
      expect(stats.get(6)).toEqual({ artwork_count: 4, sample_works: [] });
    });

    it('fails a response with no aggregation rather than counting every agent 0', async () => {
      const { service, fetch } = createTestService(
        scriptedFetch(jsonResponder({ data: [], pagination: { total: 46 } }), emptyResponder),
        { retry: { baseDelayMs: 0, maxRetries: 0 } },
      );
      const error = await rejection(service.artistWorkStats([35809], ctx));
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      const stats = await service.artistWorkStats([35809], ctx);
      expect(stats.get(35809)).toEqual({ artwork_count: 0, sample_works: [] });
      expect(fetch).toHaveBeenCalledTimes(2);
    });
  });
});

// --- Exhibitions -----------------------------------------------------------------------------------------------------

describe('AicService.searchExhibitions', () => {
  const ctx = makeCtx();
  const run = async (
    params: Partial<
      Parameters<ReturnType<typeof createTestService>['service']['searchExhibitions']>[0]
    >,
    response = jsonResponder(searchEnvelope([])),
  ) => {
    const test = createTestService(scriptedFetch(response));
    const result = await test.service.searchExhibitions(
      { sort: 'start_desc', when: 'any', limit: 10, page: 1, ...params },
      ctx,
    );
    return { result, body: searchCallOf(test.fetch).body, url: urlOfCall(test.fetch) };
  };
  const filterOf = (body: Record<string, unknown>) =>
    (body.query as { bool: { filter?: unknown[] } } | undefined)?.bool.filter;

  it.each([
    ['any', undefined],
    ['current', EXHIBITION_WHEN_FILTERS.current],
    ['upcoming', EXHIBITION_WHEN_FILTERS.upcoming],
    ['past', EXHIBITION_WHEN_FILTERS.past],
  ] as const)(
    'maps when=%s with Elasticsearch date math, never a server timestamp',
    async (when, filter) => {
      const { body, url } = await run({ when });
      expect(new URL(url).pathname).toBe('/api/v1/exhibitions/search');
      expect(filterOf(body)).toEqual(filter);
      expect(url).not.toMatch(/\d{4}-\d\d-\d\d/);
    },
  );

  it('builds an overlap window from date_from and date_to', async () => {
    const { body } = await run({ date_from: '2020-01-01', date_to: '2020-12-31' });
    expect(filterOf(body)).toEqual([
      exhibitionFromClause('2020-01-01'),
      exhibitionToClause('2020-12-31'),
    ]);
  });

  it('combines when and a date window', async () => {
    const { body } = await run({ when: 'past', date_from: '2010-01-01' });
    expect(filterOf(body)).toEqual([
      ...EXHIBITION_WHEN_FILTERS.past,
      exhibitionFromClause('2010-01-01'),
    ]);
  });

  describe('run clauses over records with missing dates', () => {
    const NOW = Date.parse('2026-11-03T18:00:00Z');
    /** Record shapes the museum holds, under the ids of real records of each shape. */
    const RUNS = [
      exhibitionRecord(1, {
        aic_start_at: '1951-01-02T00:00:00-06:00',
        aic_end_at: '1951-03-01T00:00:00-06:00',
      }),
      exhibitionRecord(3697, { aic_start_at: '1951-01-24T00:00:00-06:00', aic_end_at: null }),
      exhibitionRecord(2353, { aic_start_at: '2018-03-20T00:00:00-05:00', aic_end_at: null }),
      exhibitionRecord(8965, {
        status: 'Confirmed',
        aic_start_at: '2012-11-11T00:00:00-06:00',
        aic_end_at: null,
      }),
      exhibitionRecord(10331, {
        status: 'Confirmed',
        aic_start_at: '2025-07-11T00:00:00-05:00',
        aic_end_at: null,
      }),
      exhibitionRecord(8966, {
        status: 'Confirmed',
        aic_start_at: null,
        aic_end_at: '2018-04-09T00:00:00-05:00',
      }),
      exhibitionRecord(3276, { aic_start_at: null, aic_end_at: null }),
      exhibitionRecord(8967, { status: 'Confirmed', aic_start_at: null, aic_end_at: null }),
      // Confirmed, yet closed by its dates: dates decide wherever a closing date is recorded.
      exhibitionRecord(2, {
        status: 'Confirmed',
        aic_start_at: '1993-10-05T00:00:00-05:00',
        aic_end_at: '1994-01-09T00:00:00-06:00',
      }),
      exhibitionRecord(3, {
        status: 'Confirmed',
        aic_start_at: '2026-10-01T00:00:00-05:00',
        aic_end_at: '2027-01-10T00:00:00-06:00',
      }),
      exhibitionRecord(4, {
        status: 'Confirmed',
        aic_start_at: '2027-02-01T00:00:00-06:00',
        aic_end_at: '2027-05-01T00:00:00-05:00',
      }),
    ];
    const DATED = [1, 3697, 2353, 8965, 10331, 8966, 2, 3, 4];

    /**
     * Evaluates the Elasticsearch clause subset the exhibition filters send against one record:
     * `bool` (a should-only bool needs one match), `exists`, `term`, and `range` over dates with
     * `now`. Any other shape throws, so a clause the evaluator cannot read never passes.
     */
    const matches = (clause: unknown, record: Record<string, unknown>): boolean => {
      const entries = Object.entries(clause as Record<string, Record<string, unknown>>);
      const [kind, spec] = entries[0] ?? [];
      if (entries.length !== 1 || spec === undefined) throw new Error(JSON.stringify(clause));
      if (kind === 'bool') {
        const { filter = [], must_not = [], should, ...rest } = spec as Record<string, unknown[]>;
        if (Object.keys(rest).length > 0 || (should && filter.length + must_not.length > 0)) {
          throw new Error(`Unsupported bool ${JSON.stringify(clause)}`);
        }
        if (should) return should.some((inner) => matches(inner, record));
        return (
          filter.every((inner) => matches(inner, record)) &&
          !must_not.some((inner) => matches(inner, record))
        );
      }
      if (kind === 'exists') return record[String(spec.field)] != null;
      const [field, operand] = Object.entries(spec)[0] ?? [];
      if (field === undefined) throw new Error(JSON.stringify(clause));
      if (kind === 'term') return record[field] === operand;
      if (kind !== 'range') throw new Error(`Unsupported clause ${JSON.stringify(clause)}`);
      const value = record[field];
      if (typeof value !== 'string') return false;
      const at = Date.parse(value);
      return Object.entries(operand as Record<string, string>).every(([op, bound]) => {
        if (bound !== 'now' && !/^\d{4}-\d\d-\d\d$/.test(bound)) throw new Error(bound);
        const limit = bound === 'now' ? NOW : Date.parse(bound);
        if (op === 'gte') return at >= limit;
        if (op === 'gt') return at > limit;
        if (op === 'lte') return at <= limit;
        if (op === 'lt') return at < limit;
        throw new Error(`Unsupported range operator ${op}`);
      });
    };
    const idsMatching = async (params: Parameters<typeof run>[0]) => {
      const filter = filterOf((await run(params)).body) ?? [];
      return RUNS.filter((record) => filter.every((clause) => matches(clause, record))).map(
        ({ id }) => id,
      );
    };
    const year = (y: number) => ({ date_from: `${y}-01-01`, date_to: `${y}-12-31` });

    it.each([
      ['when any', { when: 'any' }, RUNS.map(({ id }) => id)],
      [
        'when current: on now, or no closing date and not Closed',
        { when: 'current' },
        [8965, 10331, 3],
      ],
      [
        'when past: closed by date, or no closing date and Closed',
        { when: 'past' },
        [1, 3697, 2353, 8966, 3276, 2],
      ],
      ['when upcoming: opens after now', { when: 'upcoming' }, [4]],
      ['the 1951 window: a Closed show matches on its opening date', year(1951), [1, 3697]],
      ['the 1951 window with when past', { ...year(1951), when: 'past' }, [1, 3697]],
      ['the 1952 window', year(1952), []],
      ['the 1994 window: dates decide over a Confirmed status', year(1994), [2]],
      ['the 2018 window: opening only, open-ended, closing only', year(2018), [2353, 8965, 8966]],
      ['the 2019 window', year(2019), [8965]],
      ['the 2011 window, before an open-ended run opens', year(2011), []],
      ['the 2013 window, inside an open-ended run', year(2013), [8965]],
      [
        'a window on today, the same set as when current',
        { date_from: '2026-11-03', date_to: '2026-11-03' },
        [8965, 10331, 3],
      ],
      ['date_from 2030-01-01 alone', { date_from: '2030-01-01' }, [8965, 10331]],
      ['date_from 1800-01-01 alone: every dated show', { date_from: '1800-01-01' }, DATED],
      ['date_to 1800-01-01 alone', { date_to: '1800-01-01' }, []],
      [
        'date_to 2018-12-31 alone: a closing date alone counts',
        { date_to: '2018-12-31' },
        [1, 3697, 2353, 8965, 8966, 2],
      ],
      ['date_to 2100-01-01 alone: every dated show', { date_to: '2100-01-01' }, DATED],
    ] as const)('matches %s', async (_name, params, ids) => {
      expect(await idsMatching(params)).toEqual(ids);
    });

    it('keeps current, past, and upcoming disjoint, leaving only the undated non-Closed show out', async () => {
      const sets = await Promise.all(
        (['current', 'past', 'upcoming'] as const).map((when) => idsMatching({ when })),
      );
      const counts = RUNS.map(({ id }) => sets.filter((ids) => ids.includes(id)).length);
      expect(counts).toEqual(RUNS.map(({ id }) => (id === 8967 ? 0 : 1)));
    });
  });

  it('ANDs exact exhibition relationship filters with text and date overlap', async () => {
    const { body } = await run({
      artwork_id: 16568,
      artist_id: 35809,
      query: 'Monet',
      when: 'past',
      date_from: '2020-01-01',
      date_to: '2020-12-31',
      sort: 'relevance',
    });
    expect(filterOf(body)).toEqual([
      ...EXHIBITION_WHEN_FILTERS.past,
      exhibitionFromClause('2020-01-01'),
      exhibitionToClause('2020-12-31'),
      { term: { artwork_ids: 16568 } },
      { term: { artist_ids: 35809 } },
    ]);
    expect(body.query).toMatchObject({
      bool: { must: [{ simple_query_string: { query: 'Monet', default_operator: 'and' } }] },
    });
    expect(body.q).toBe('Monet');
    expect(body).not.toHaveProperty('sort');
  });

  it('ranks by relevance with q and a must clause when a query is given and sort is relevance', async () => {
    const { body, result } = await run({ query: 'impressionism', sort: 'relevance' });
    expect(body.q).toBe('impressionism');
    expect(body).not.toHaveProperty('sort');
    expect(result.sort_applied).toBe('relevance');
  });

  it('falls back to start_desc when relevance is asked for without a query', async () => {
    const { body, result } = await run({ sort: 'relevance' });
    expect(body).not.toHaveProperty('q');
    expect(body.sort).toEqual([{ aic_start_at: { order: 'desc' } }]);
    expect(result.sort_applied).toBe('start_desc');
  });

  it.each([
    ['start_asc', 'asc'],
    ['start_desc', 'desc'],
  ] as const)('sorts %s without q even when a query is present', async (sort, order) => {
    const { body, result } = await run({ query: 'impressionism', sort });
    expect(body).not.toHaveProperty('q');
    expect(body.sort).toEqual([{ aic_start_at: { order } }]);
    expect((body.query as { bool: { must: unknown[] } }).bool.must).toEqual([
      { simple_query_string: { query: 'impressionism', default_operator: 'and' } },
    ]);
    expect(result.sort_applied).toBe(sort);
  });

  it('preserves linked artwork order and duplicates even without titles', async () => {
    const { result } = await run(
      {},
      jsonResponder(searchEnvelope([exhibitionRecord(1, { artwork_ids: [12, 10, 12] })])),
    );
    expect(result.exhibitions[0]).toMatchObject({
      artwork_count: 3,
      artworks: [{ id: 12 }, { id: 10 }, { id: 12 }],
    });
  });

  it('pairs by raw index only when the original arrays align', async () => {
    const { result } = await run(
      { include_artwork_titles: true },
      jsonResponder(
        searchEnvelope([
          exhibitionRecord(1, {
            artwork_ids: [10, null, 12, 13, -1, 0, Number.MAX_SAFE_INTEGER + 1],
            artwork_titles: ['A', 'Wrong', 'C', null, 'D', 'E', 'F'],
          }),
          exhibitionRecord(2, { artwork_ids: [10, null, 12], artwork_titles: ['A', 'Wrong'] }),
        ]),
      ),
    );
    expect(result.exhibitions[0]?.artworks).toEqual([
      { id: 10, title: 'A' },
      { id: 12, title: 'C' },
      { id: 13 },
    ]);
    expect(result.exhibitions[1]?.artworks).toEqual([{ id: 10 }, { id: 12 }]);
  });

  it.each([true, false])(
    'isolates cached projections with titles requested first: %s',
    async (first) => {
      const response = searchEnvelope([
        exhibitionRecord(1, { artwork_ids: [10], artwork_titles: ['A'] }),
      ]);
      const test = createTestService(scriptedFetch(jsonResponder(response)));
      for (const include of [first, !first, first, !first]) {
        const result = await test.service.searchExhibitions(
          { sort: 'start_desc', when: 'any', limit: 10, page: 1, include_artwork_titles: include },
          ctx,
        );
        expect(result.exhibitions[0]?.artworks).toEqual(
          include ? [{ id: 10, title: 'A' }] : [{ id: 10 }],
        );
      }
      expect(test.fetch).toHaveBeenCalledTimes(2);
      for (const [index, include] of [first, !first].entries()) {
        expect(
          String(searchCallOf(test.fetch, index).body.fields).split(',').includes('artwork_titles'),
        ).toBe(include);
      }
    },
  );

  it('maps a populated exhibition, pairing artwork ids with titles by index', async () => {
    const { result } = await run(
      { include_artwork_titles: true },
      jsonResponder(
        searchEnvelope([
          exhibitionRecord(1, {
            status: 'Confirmed',
            gallery_title: 'Gallery 100',
            short_description: '<p>A <em>synthetic</em> show.</p>',
            web_url: 'https://www.artic.edu/exhibitions/1',
            image_id: IMAGE_ID,
            image_url: 'https://imgix.example.test/x.jpg',
            artwork_ids: [10, 11],
            artwork_titles: ['Work <em>A</em>', 'Work B'],
            artist_ids: [900],
            is_featured: true,
          }),
        ]),
      ),
    );
    expect(result.exhibitions[0]).toEqual({
      id: 1,
      title: 'Synthetic Exhibition 1',
      status: 'Confirmed',
      start: '2020-01-01T00:00:00-06:00',
      end: '2020-06-01T00:00:00-05:00',
      gallery: 'Gallery 100',
      summary: 'A synthetic show.',
      web_url: 'https://www.artic.edu/exhibitions/1',
      image_url: `${IIIF_URL}/${IMAGE_ID}/full/843,/0/default.jpg`,
      is_featured: true,
      artwork_count: 2,
      artworks: [
        { id: 10, title: 'Work A' },
        { id: 11, title: 'Work B' },
      ],
      artist_ids: [900],
    });
  });

  it('gives each artwork its id alone when ids and titles differ in length', async () => {
    const { result } = await run(
      { include_artwork_titles: true },
      jsonResponder(
        searchEnvelope([
          exhibitionRecord(1, { artwork_ids: [10, 11, 12], artwork_titles: ['Only one'] }),
        ]),
      ),
    );
    expect(result.exhibitions[0]?.artworks).toEqual([{ id: 10 }, { id: 11 }, { id: 12 }]);
    expect(result.exhibitions[0]?.artwork_count).toBe(3);
  });

  it('never pairs a blank title', async () => {
    const { result } = await run(
      { include_artwork_titles: true },
      jsonResponder(
        searchEnvelope([exhibitionRecord(1, { artwork_ids: [10, 11], artwork_titles: ['', 'B'] })]),
      ),
    );
    expect(result.exhibitions[0]?.artworks).toEqual([{ id: 10 }, { id: 11, title: 'B' }]);
  });

  it('falls back to the upstream image_url when there is no image id, and omits both when absent', async () => {
    const { result } = await run(
      {},
      jsonResponder(
        searchEnvelope([
          exhibitionRecord(1, { image_url: 'https://imgix.example.test/x.jpg' }),
          exhibitionRecord(2),
        ]),
      ),
    );
    expect(result.exhibitions[0]?.image_url).toBe('https://imgix.example.test/x.jpg');
    expect(result.exhibitions[1]).not.toHaveProperty('image_url');
  });

  it('omits URLs that are not http or https, and reads a malformed image id as absent', async () => {
    const { result } = await run(
      {},
      jsonResponder(
        searchEnvelope([
          exhibitionRecord(1, {
            web_url: 'javascript:alert(1)',
            image_url: 'data:image/png;base64,AAAA',
          }),
          exhibitionRecord(2, {
            image_id: '../x?y',
            image_url: 'https://imgix.example.test/x.jpg',
          }),
          exhibitionRecord(3, { image_id: '../x?y' }),
        ]),
      ),
    );
    expect(result.exhibitions[0]).not.toHaveProperty('web_url');
    expect(result.exhibitions[0]).not.toHaveProperty('image_url');
    expect(result.exhibitions[1]?.image_url).toBe('https://imgix.example.test/x.jpg');
    expect(result.exhibitions[2]).not.toHaveProperty('image_url');
  });

  it('omits what an older sparse exhibition lacks', async () => {
    const { result } = await run({}, jsonResponder(searchEnvelope([{ id: 5, title: 'Old show' }])));
    expect(result.exhibitions[0]).toEqual({
      id: 5,
      title: 'Old show',
      artwork_count: 0,
      artworks: [],
      artist_ids: [],
    });
  });

  it('keeps is_featured false but drops a non-boolean', async () => {
    const { result } = await run(
      {},
      jsonResponder(
        searchEnvelope([
          exhibitionRecord(1, { is_featured: false }),
          exhibitionRecord(2, { is_featured: null }),
        ]),
      ),
    );
    expect(result.exhibitions[0]?.is_featured).toBe(false);
    expect(result.exhibitions[1]).not.toHaveProperty('is_featured');
  });

  it('requests document_ids, cleans and deduplicates them in exhibition order, and keeps them off Exhibition rows', async () => {
    const u1 = textUuid(1);
    const u2 = textUuid(2);
    const { result, body } = await run(
      {},
      jsonResponder(
        searchEnvelope([
          exhibitionRecord(6362, { document_ids: [u1, '', '  ', null, 42, u2, u1] }),
          exhibitionRecord(8965, { document_ids: [] }),
          { id: 9000, title: 'Sparse show' },
        ]),
      ),
    );
    expect(String(body.fields).split(',')).toContain('document_ids');
    expect(result.document_ids.get(6362)).toEqual([u1, u2]);
    expect(result.document_ids.get(8965)).toEqual([]);
    expect(result.document_ids.get(9000)).toEqual([]);
    for (const exhibition of result.exhibitions) {
      expect(exhibition).not.toHaveProperty('document_ids');
    }
  });
});

// --- Mobile sounds -----------------------------------------------------------------------------------------------------

describe('AicService.searchMobileSounds', () => {
  const ctx = makeCtx();

  it('searches stop titles and transcripts with AND semantics', async () => {
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    await service.searchMobileSounds({ query: 'water lilies', limit: 5, page: 2 }, ctx);
    const url = urlOfCall(fetch);
    expect(new URL(url).pathname).toBe('/api/v1/mobile-sounds/search');
    expect(searchBodyOf(url)).toEqual({
      q: 'water lilies',
      query: {
        bool: {
          must: [{ simple_query_string: { query: 'water lilies', default_operator: 'and' } }],
        },
      },
      page: 2,
      limit: 5,
      fields: 'id,title,web_url,transcript',
      preference: SEARCH_PREFERENCE,
    });
  });

  it('maps stops, converting transcript markup and keeping the encoded MP3 URL', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          searchEnvelope(
            [
              mobileSoundRecord(1, { title: 'Stop <em>One</em>' }),
              mobileSoundRecord(2, { transcript: null, web_url: '' }),
            ],
            2,
            { license: MOBILE_SOUND_LICENSE },
          ),
        ),
      ),
    );
    const result = await service.searchMobileSounds({ query: 'a', limit: 5, page: 1 }, ctx);
    expect(result.license_text).toBe(MOBILE_SOUND_LICENSE);
    expect(result.total).toBe(2);
    expect(result.stops[0]).toEqual({
      id: 1,
      title: 'Stop One',
      audio_url: 'https://www.artic.edu/iiif/audio/970%20fixed.mp3',
      transcript: 'First paragraph.\n\nSecond paragraph.',
    });
    expect(result.stops[1]).toEqual({ id: 2, title: 'Synthetic audio stop 2' });
  });

  it('omits an audio URL that is not http or https', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          searchEnvelope([mobileSoundRecord(1, { web_url: 'javascript:alert(1)' })], 1, {
            license: MOBILE_SOUND_LICENSE,
          }),
        ),
      ),
    );
    const result = await service.searchMobileSounds({ query: 'a', limit: 5, page: 1 }, ctx);
    expect(result.stops[0]).not.toHaveProperty('audio_url');
  });
});

// --- aggregate ---------------------------------------------------------------------------------------------------------------

describe('AicService.aggregate', () => {
  const ctx = makeCtx();

  it('aggregates one keyword field whole, 10,000 values, with no query by default', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(jsonResponder(aggregationEnvelope('v', []))),
    );
    await service.aggregate('style_titles.keyword', { public_domain_only: false }, ctx);
    expect(searchBodyOf(urlOfCall(fetch))).toEqual({
      limit: 0,
      aggs: { v: { terms: { field: 'style_titles.keyword', size: 10000 } } },
      preference: SEARCH_PREFERENCE,
    });
  });

  it('restricts to public-domain works and passes the include regex through', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(jsonResponder(aggregationEnvelope('v', []))),
    );
    await service.aggregate(
      'style_titles.keyword',
      { public_domain_only: true, include: '.*[iI].*' },
      ctx,
    );
    expect(searchBodyOf(urlOfCall(fetch))).toEqual({
      limit: 0,
      query: { bool: { filter: [{ term: { is_public_domain: true } }] } },
      aggs: { v: { terms: { field: 'style_titles.keyword', size: 10000, include: '.*[iI].*' } } },
      preference: SEARCH_PREFERENCE,
    });
  });

  it('omits a blank include', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(jsonResponder(aggregationEnvelope('v', []))),
    );
    await service.aggregate(
      'style_titles.keyword',
      { public_domain_only: false, include: '' },
      ctx,
    );
    expect(searchBodyOf(urlOfCall(fetch)).aggs).toEqual({
      v: { terms: { field: 'style_titles.keyword', size: 10000 } },
    });
  });

  it('returns buckets with stringified keys and the remainder count', async () => {
    const { service } = createTestService(
      scriptedFetch(
        jsonResponder(
          aggregationEnvelope(
            'v',
            [
              { key: 'Impressionism', doc_count: 9 },
              { key: 2024, doc_count: 3 },
            ],
            41,
          ),
        ),
      ),
    );
    const result = await service.aggregate(
      'style_titles.keyword',
      { public_domain_only: false },
      ctx,
    );
    expect(result).toEqual({
      buckets: [
        { key: 'Impressionism', doc_count: 9 },
        { key: '2024', doc_count: 3 },
      ],
      license_text: ARTWORK_LICENSE,
      sum_other_doc_count: 41,
    });
  });

  it('fails a response without the aggregation rather than reporting no values', async () => {
    const { service } = createTestService(scriptedFetch(jsonResponder(searchEnvelope([], 133425))));
    const error = await rejection(
      service.aggregate('style_titles.keyword', { public_domain_only: false }, ctx),
    );
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toContain('not the expected JSON envelope');
  });
});

// --- Search paging ----------------------------------------------------------------------------------------------------------------

describe('AicService search paging', () => {
  const ctx = makeCtx();
  type Paging = { limit: number; page: number };
  type Service = ReturnType<typeof createTestService>['service'];

  /** Each paged search, and the JSON it sends with `paging` in place of its paging keys. */
  const SEARCHES: [string, (s: Service, p: Paging) => Promise<unknown>, (p: string) => string][] = [
    [
      'searchArtworks',
      (service, paging) => service.searchArtworks(artworkParams(paging), ctx),
      (paging) =>
        `{${paging},"fields":"id,title,main_reference_number,fiscal_year,artist_display,artist_id,publishing_verification_level,date_display,date_start,date_end,medium_display,dimensions,artwork_type_title,department_title,place_of_origin,is_public_domain,is_on_view,gallery_title,image_id,thumbnail","preference":"aic"}`,
    ],
    [
      'searchAgents',
      (service, paging) =>
        service.searchAgents({ artists_only: false, query: 'monet', ...paging }, ctx),
      (paging) =>
        `{"q":"monet","query":{"bool":{"must":[{"simple_query_string":{"query":"monet","fields":["title","alt_titles","sort_title"],"default_operator":"and"}}]}},${paging},"fields":"id,title,sort_title,alt_titles,is_artist,agent_type_title,birth_date,death_date,description,ulan_id","preference":"aic"}`,
    ],
    [
      'searchExhibitions',
      (service, paging) =>
        service.searchExhibitions(
          { sort: 'start_desc', when: 'any', include_artwork_titles: true, ...paging },
          ctx,
        ),
      (paging) =>
        `{"sort":[{"aic_start_at":{"order":"desc"}}],${paging},"fields":"id,title,status,aic_start_at,aic_end_at,gallery_id,gallery_title,short_description,web_url,image_id,image_url,artwork_ids,artwork_titles,artist_ids,is_featured,document_ids","preference":"aic"}`,
    ],
    [
      'searchMobileSounds',
      (service, paging) => service.searchMobileSounds({ query: 'monet', ...paging }, ctx),
      (paging) =>
        `{"q":"monet","query":{"bool":{"must":[{"simple_query_string":{"query":"monet","default_operator":"and"}}]}},${paging},"fields":"id,title,web_url,transcript","preference":"aic"}`,
    ],
  ];

  it.each(SEARCHES)(
    '%s sends page and limit byte for byte off the page that crosses match 1,000',
    async (_name, run, json) => {
      for (const [page, limit] of [
        [1, 10],
        [83, 12],
        [10, 100],
        [100, 10],
        [1000, 1],
        // Past the window: the tools refuse these, and the API does when the service is asked.
        [85, 12],
        [11, 100],
      ] as const) {
        const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
        await run(service, { page, limit });
        expect(queryParam(urlOfCall(fetch), 'params')).toBe(
          json(`"page":${page},"limit":${limit}`),
        );
      }
    },
  );

  it('sends page and limit for a counts-only search on any page', async () => {
    const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
    await service.searchArtworks(artworkParams({ page: 1000, limit: 0 }), ctx);
    expect(queryParam(urlOfCall(fetch), 'params')).toMatch(/^\{"page":1000,"limit":0,"fields":/);
  });

  it.each(SEARCHES)(
    '%s sends from and the limit left inside the window on the page that crosses match 1,000',
    async (_name, run, json) => {
      for (const [page, limit, from, left] of [
        [84, 12, 996, 4],
        [34, 30, 990, 10],
        [143, 7, 994, 6],
        [11, 99, 990, 10],
        [38, 27, 999, 1],
      ] as const) {
        const { service, fetch } = createTestService(scriptedFetch(emptyResponder));
        await run(service, { page, limit });
        expect(queryParam(urlOfCall(fetch), 'params')).toBe(json(`"from":${from},"limit":${left}`));
      }
    },
  );

  it('posts from and the remaining limit when the crossing page is past the GET limit', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(behindFirewall(numberedSearch(1005, artworkRecord))),
    );
    const result = await service.searchArtworks(
      artworkParams({ query: '版画'.repeat(100), page: 84, limit: 12 }),
      ctx,
    );
    const call = searchCallOf(fetch);
    expect(call.method).toBe('POST');
    expect(call.body).toMatchObject({ from: 996, limit: 4 });
    expect(call.body).not.toHaveProperty('page');
    expect(result.artworks.map((artwork) => artwork.id)).toEqual([997, 998, 999, 1000]);
    expect(result.total).toBe(1005);
  });

  it('keeps the crossing page in its own cache entry', async () => {
    const { service, fetch } = createTestService(
      scriptedFetch(numberedSearch(5000, artworkRecord)),
    );
    const idsOfPage = async (page: number, limit: number) =>
      (await service.searchArtworks(artworkParams({ page, limit }), ctx)).artworks.map(
        (artwork) => artwork.id,
      );
    expect(await idsOfPage(84, 12)).toEqual([997, 998, 999, 1000]);
    expect(await idsOfPage(250, 4)).toEqual([997, 998, 999, 1000]);
    expect(await idsOfPage(84, 12)).toEqual([997, 998, 999, 1000]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

// --- Routed integration across calls ------------------------------------------------------------------------------------------------

describe('AicService across routes', () => {
  it('serves different resources from the same instance and cache', async () => {
    const fetch = routedFetch({
      '/api/v1/artworks': jsonResponder(envelope([artworkRecord(1)])),
      '/api/v1/sounds/search': jsonResponder(envelope([soundRecord(soundUuid(1))])),
    });
    const { service } = createTestService(fetch);
    const ctx = makeCtx();
    const artworks = await service.getArtworks([1], [], ctx);
    const sounds = await service.getSounds([soundUuid(1)], ctx);
    expect(artworks.entries).toHaveLength(1);
    expect(sounds.sounds).toHaveLength(1);
    await service.getArtworks([1], [], ctx);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
