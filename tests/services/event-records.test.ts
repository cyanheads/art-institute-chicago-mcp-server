/**
 * @fileoverview The visitor calendar shares listing order, deadlines and cancellation with the collection.
 * @module tests/services/event-records.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, expect, it, vi } from 'vitest';
import { disposeAicService, getAicService, initAicService } from '@/services/aic/aic-service.js';
import {
  EVENT_AUDIENCES,
  EVENT_TYPES,
  loadEventRecords,
  loadHours,
} from '@/services/aic/event-records.js';
import {
  barrier,
  behindFirewall,
  byIdsResponder,
  hangingResponder,
  idsOf,
  jsonResponder,
  numberedSearch,
  queryParam,
  rejection,
  routedFetch,
  scriptedFetch,
  searchCallOf,
  TEST_CONTACT,
  TEST_VERSION,
  urlOfCall,
} from '../fixtures/aic-service-kit.js';
import { installAicService } from '../fixtures/aic-tool-kit.js';
import { envelope, searchEnvelope } from '../fixtures/aic-upstream.js';

afterEach(() => {
  disposeAicService();
  vi.useRealTimers();
});

it('orders sparse event listings by requested ID and preserves explicit false flags on cache hits', async () => {
  const fetch = installAicService(
    scriptedFetch(
      byIdsResponder((id) => (id === 999 ? undefined : { id, is_registration_required: id === 5 })),
    ),
  );
  const { client } = getAicService();
  for (let read = 0; read < 2; read++) {
    const result = await client.getByIds(
      '/events',
      [5, 999, 7],
      'id,is_registration_required',
      createMockContext(),
    );
    expect(result.found).toEqual([
      { id: 5, is_registration_required: true },
      { id: 7, is_registration_required: false },
    ]);
    expect(result.missing_ids).toEqual([999]);
  }
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(idsOf(urlOfCall(fetch))).toEqual([5, 999, 7]);
});

const SEARCH = '/api/v1/event-occurrences/search';
const EVENTS = '/api/v1/events';
const EVENTS_SEARCH = '/api/v1/events/search';
const HOURS = '/api/v1/hours';
const EXPECTED_EVENT_FIELDS =
  'id,is_member_exclusive,is_free,is_registration_required,audience_id,alt_audience_ids,event_type_id,alt_event_type_ids';
const input = { page: 1, limit: 100 };
const occurrence = {
  id: 'public',
  event_id: 23,
  start_at: '2099-08-20T11:00:00-05:00',
  is_private: false,
};
const primary = jsonResponder(searchEnvelope([occurrence]));
const parents = byIdsResponder((id) => ({
  id,
  is_free: true,
  is_member_exclusive: false,
  is_registration_required: true,
}));
const schedule = jsonResponder(
  envelope([{ monday_is_closed: false, monday_public_open: 'PT09H05M' }]),
);

it('starts two supplemental fetches together, shares all three requests, and normalizes cached bytes identically', async () => {
  const ready = barrier(2);
  const fetch = routedFetch({
    [SEARCH]: primary,
    [EVENTS]: ready(parents),
    [HOURS]: ready(schedule),
  });
  initAicService({ contact: TEST_CONTACT, version: TEST_VERSION, fetch });
  const read = () => loadEventRecords(input, createMockContext());
  const [first, joined] = await Promise.all([read(), read()]);
  expect(first.occurrences).toMatchObject([
    {
      id: 'public',
      event_id: 23,
      is_free: true,
      is_member_exclusive: false,
      is_registration_required: true,
    },
  ]);
  expect(first.hours?.weekdays[0]).toEqual({
    weekday: 'monday',
    is_closed: false,
    public_open: '09:05',
  });
  expect(joined).toEqual(first);
  expect(await read()).toEqual(first);
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([SEARCH, EVENTS, HOURS]);
});

it('preserves a full page of distinct parents under the default pacer when both supplemental routes time out', async () => {
  vi.useFakeTimers();
  const fetch = routedFetch({
    [SEARCH]: numberedSearch(101, (n) => ({
      ...occurrence,
      id: String(n),
      event_id: Number.MAX_SAFE_INTEGER - n,
    })),
    [EVENTS]: hangingResponder,
    [HOURS]: hangingResponder,
  });
  initAicService({ contact: TEST_CONTACT, version: TEST_VERSION, fetch });
  const pending = loadEventRecords(input, createMockContext());
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([SEARCH, EVENTS, HOURS]);
  expect(idsOf(urlOfCall(fetch, 1))).toHaveLength(100);
  await vi.advanceTimersByTimeAsync(20_001);
  const page = await pending;
  expect(page.occurrences).toHaveLength(100);
  expect(page.notices).toEqual([
    expect.stringContaining('Event details'),
    expect.stringContaining('Hours'),
  ]);
  expect(page).not.toHaveProperty('hours');
});

it.each([SEARCH, EVENTS, HOURS])('propagates cancellation during %s', async (path) => {
  const controller = new AbortController();
  const stop = new DOMException('cancelled', 'AbortError');
  installAicService(
    routedFetch({
      [SEARCH]: primary,
      [EVENTS]: parents,
      [HOURS]: schedule,
      [path]: (url, init) => {
        controller.abort(stop);
        return hangingResponder(url, init);
      },
    }),
  );
  await expect(
    loadEventRecords(input, createMockContext({ signal: controller.signal })),
  ).rejects.toBe(stop);
});

it.each([
  searchEnvelope([{ ...occurrence, id: 23 }]),
  searchEnvelope([{ ...occurrence, id: ' ' }]),
  searchEnvelope([{ ...occurrence, event_id: '23' }]),
  searchEnvelope([{ ...occurrence, start_at: '2027-05-12' }]),
  searchEnvelope([occurrence], -1),
  searchEnvelope([occurrence], 1, { license: '' }),
  envelope([occurrence]),
])('rejects malformed occurrence envelope %# before cache or secondary calls', async (bad) => {
  const fetch = installAicService(scriptedFetch(jsonResponder(bad), primary, parents, schedule));
  const result = await loadEventRecords(input, createMockContext());
  expect(result.occurrences).toMatchObject([{ id: 'public', is_free: true }]);
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    SEARCH,
    SEARCH,
    EVENTS,
    HOURS,
  ]);
});

it.each([envelope([]), envelope([{}]), envelope([{ monday_is_closed: true }], { license: null })])(
  'propagates an unreadable hours-only response %#',
  async (bad) => {
    installAicService(scriptedFetch(jsonResponder(bad)));
    await expect(loadHours(createMockContext())).rejects.toThrow(/unreadable/);
  },
);

it('deduplicates repeated normalized descriptions per event_id on one page and resets across pages', async () => {
  const page1Rows = [
    { ...occurrence, id: '1', event_id: 6646, description: '<p>   </p>' },
    { ...occurrence, id: '2', event_id: 6646, description: '<p>Pattern Portals</p>' },
    { ...occurrence, id: '3', event_id: 6646, description: '<div>Pattern   Portals</div>' },
    { ...occurrence, id: '4', event_id: 6195, description: '<p>Alpha</p>' },
    { ...occurrence, id: '5', event_id: 6195, description: '<p>Beta</p>' },
    { ...occurrence, id: '6', event_id: 6195, description: '<p>Alpha</p>' },
    { ...occurrence, id: '7', event_id: 6195, description: '<p>Beta</p>' },
    { ...occurrence, id: '8', event_id: 6514, description: '<p>Alpha</p>' },
  ];
  const page2Rows = [
    { ...occurrence, id: '9', event_id: 6646, description: '<p>Pattern Portals</p>' },
  ];
  const fetch = installAicService(
    routedFetch({
      [SEARCH]: (url, init) => {
        const body = JSON.parse(new URL(url).searchParams.get('params') ?? '{}') as {
          page?: number;
        };
        return jsonResponder(
          searchEnvelope(body.page === 2 ? page2Rows : page1Rows, page1Rows.length + 1),
        )(url, init);
      },
      [EVENTS]: parents,
      [HOURS]: schedule,
    }),
  );
  const first = await loadEventRecords({ page: 1, limit: 10 }, createMockContext());
  expect(first.occurrences.map((row) => row.description)).toEqual([
    undefined,
    'Pattern Portals',
    undefined,
    'Alpha',
    'Beta',
    undefined,
    'Beta',
    'Alpha',
  ]);
  expect(first.occurrences[0]).not.toHaveProperty('description');
  expect(first.occurrences[2]).not.toHaveProperty('description');
  expect(first.occurrences[5]).not.toHaveProperty('description');
  expect(first.omittedRepeatedDescriptions).toBe(true);

  // Cache hit normalizes and deduplicates identically with no extra fetches.
  const cached = await loadEventRecords({ page: 1, limit: 10 }, createMockContext());
  expect(cached).toEqual(first);
  expect(fetch).toHaveBeenCalledTimes(3);

  // Page 2 resets the baseline and keeps its single description with omittedRepeatedDescriptions false.
  const second = await loadEventRecords({ page: 2, limit: 10 }, createMockContext());
  expect(second.occurrences.map((row) => row.description)).toEqual(['Pattern Portals']);
  expect(second.omittedRepeatedDescriptions).toBe(false);
});

it('requests the expanded 8-field projection on unfiltered /events?ids= and normalizes labels primary-first', async () => {
  const fetch = installAicService(
    routedFetch({
      [SEARCH]: jsonResponder(
        searchEnvelope([
          { ...occurrence, id: 'a', event_id: 5758 },
          { ...occurrence, id: 'b', event_id: 4556 },
          { ...occurrence, id: 'c', event_id: 5170 },
        ]),
      ),
      [EVENTS]: byIdsResponder((id) => {
        if (id === 5758)
          return {
            id,
            is_free: false,
            is_member_exclusive: false,
            is_registration_required: false,
            audience_id: 8,
            alt_audience_ids: [2, 8],
            event_type_id: 4,
            alt_event_type_ids: [4, 5],
          };
        if (id === 4556)
          return {
            id,
            is_free: true,
            is_member_exclusive: false,
            is_registration_required: false,
            audience_id: 7,
            alt_audience_ids: [3, 2, 7, '1', null],
            event_type_id: 4,
            alt_event_type_ids: [42],
          };
        return {
          id,
          is_free: false,
          is_member_exclusive: false,
          is_registration_required: false,
          audience_id: null,
          alt_audience_ids: [42, 0],
          event_type_id: 2,
          alt_event_type_ids: [7, 0],
        };
      }),
      [HOURS]: schedule,
    }),
  );
  const result = await loadEventRecords(input, createMockContext());
  expect(queryParam(urlOfCall(fetch, 1), 'fields')).toBe(EXPECTED_EVENT_FIELDS);
  expect(result.occurrences[0]).toMatchObject({
    audiences: ['luminary', 'members'],
    event_types: ['special_event', 'talk'],
  });
  expect(result.occurrences[1]).toMatchObject({
    audiences: ['general_public', 'members'],
    event_types: ['special_event'],
  });
  expect(result.occurrences[2]).not.toHaveProperty('audiences');
  expect(result.occurrences[2]).not.toHaveProperty('event_types');
});

it.each([
  ['families', 1],
  ['members', 2],
  ['general_public', 3],
  ['teens', 4],
  ['researchers', 5],
  ['educators', 6],
  ['luminary', 8],
] as const)('maps audience %s to museum id %i in /events/search', async (audience, id) => {
  expect(EVENT_AUDIENCES).toContain(audience);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));
  const fetch = installAicService(
    routedFetch({
      [EVENTS_SEARCH]: jsonResponder(searchEnvelope([], 0)),
      [HOURS]: schedule,
    }),
  );
  const result = await loadEventRecords({ page: 1, limit: 10, audience }, createMockContext());
  expect(result.occurrences).toEqual([]);
  expect(result.total).toBe(0);
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([EVENTS_SEARCH, HOURS]);
  expect(searchCallOf(fetch, 0).body).toEqual({
    fields: EXPECTED_EVENT_FIELDS,
    limit: 100,
    page: 1,
    preference: 'aic',
    sort: [{ id: 'asc' }],
    query: {
      bool: {
        filter: [
          { range: { end_date: { gte: '2026-12-28', time_zone: 'America/Chicago' } } },
          {
            bool: {
              should: [{ term: { audience_id: id } }, { term: { alt_audience_ids: id } }],
              minimum_should_match: 1,
            },
          },
        ],
      },
    },
  });
});

it.each([
  ['class', 1],
  ['screening', 3],
  ['special_event', 4],
  ['talk', 5],
  ['tour', 6],
] as const)('maps event_type %s to museum id %i in /events/search', async (event_type, id) => {
  expect(EVENT_TYPES).toContain(event_type);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));
  const fetch = installAicService(
    routedFetch({
      [EVENTS_SEARCH]: jsonResponder(searchEnvelope([], 0)),
      [HOURS]: schedule,
    }),
  );
  await loadEventRecords({ page: 1, limit: 10, event_type }, createMockContext());
  expect(searchCallOf(fetch, 0).body.query).toEqual({
    bool: {
      filter: [
        { range: { end_date: { gte: '2026-12-28', time_zone: 'America/Chicago' } } },
        {
          bool: {
            should: [{ term: { event_type_id: id } }, { term: { alt_event_type_ids: id } }],
            minimum_should_match: 1,
          },
        },
      ],
    },
  });
});

it('reuses /events/search rows, checks booking-flag notices only for returned occurrence event_ids, and skips /events?ids=', async () => {
  const fetch = installAicService(
    routedFetch({
      [EVENTS_SEARCH]: jsonResponder(
        searchEnvelope([
          {
            id: 6570,
            is_free: true,
            is_member_exclusive: false,
            is_registration_required: false,
            audience_id: 3,
            alt_audience_ids: [1, 4],
            event_type_id: 1,
            alt_event_type_ids: [],
          },
          {
            id: 6649,
            is_free: true,
            audience_id: 1,
            alt_audience_ids: [3],
            event_type_id: 4,
            alt_event_type_ids: [],
          },
        ]),
      ),
      [SEARCH]: jsonResponder(searchEnvelope([{ ...occurrence, id: 'occ-1', event_id: 6570 }])),
      [HOURS]: schedule,
    }),
  );
  const result = await loadEventRecords(
    { page: 1, limit: 10, audience: 'families' },
    createMockContext(),
  );
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    EVENTS_SEARCH,
    SEARCH,
    HOURS,
  ]);
  expect(result.notices).toEqual([]);
  expect(result.occurrences).toEqual([
    {
      id: 'occ-1',
      event_id: 6570,
      start_at: occurrence.start_at,
      is_free: true,
      is_member_exclusive: false,
      is_registration_required: false,
      audiences: ['general_public', 'families', 'teens'],
      event_types: ['class'],
    },
  ]);
});

it('retains /events/search license_text when 0 matched events short-circuit and /hours degrades', async () => {
  const fetch = installAicService(
    routedFetch({
      [EVENTS_SEARCH]: jsonResponder(searchEnvelope([], 0, { license: 'Events search license.' })),
      [HOURS]: jsonResponder({}, 503),
    }),
  );
  const result = await loadEventRecords(
    { page: 1, limit: 10, audience: 'researchers' },
    createMockContext(),
  );
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    EVENTS_SEARCH,
    HOURS,
    HOURS,
    HOURS,
  ]);
  expect(result.license_text).toBe('Events search license.');
  expect(result.occurrences).toEqual([]);
  expect(result.total).toBe(0);
  expect(result).not.toHaveProperty('hours');
  expect(result.notices).toEqual([expect.stringContaining('Hours could not be loaded')]);
});

it('pages /events/search past 100 events up to 1,000, sends POST when event_id terms pass GET limit, and skips /events?ids=', async () => {
  const totalEvents = 250;
  const fetch = installAicService(
    routedFetch({
      [EVENTS_SEARCH]: behindFirewall(
        numberedSearch(totalEvents, (n) => ({
          id: 5000 + n,
          is_free: true,
          is_member_exclusive: false,
          is_registration_required: false,
          audience_id: 3,
          alt_audience_ids: [],
          event_type_id: 5,
          alt_event_type_ids: [],
        })),
      ),
      [SEARCH]: behindFirewall(
        jsonResponder(searchEnvelope([{ ...occurrence, id: 'occ-250', event_id: 5250 }])),
      ),
      [HOURS]: schedule,
    }),
  );
  const result = await loadEventRecords(
    { page: 1, limit: 10, audience: 'general_public' },
    createMockContext(),
  );
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    EVENTS_SEARCH,
    EVENTS_SEARCH,
    EVENTS_SEARCH,
    SEARCH,
    HOURS,
  ]);
  expect(searchCallOf(fetch, 0).body.page).toBe(1);
  expect(searchCallOf(fetch, 1).body.page).toBe(2);
  expect(searchCallOf(fetch, 2).body.page).toBe(3);
  const occurrenceCall = searchCallOf(fetch, 3);
  expect(occurrenceCall.method).toBe('POST');
  const filter = (occurrenceCall.body.query as { bool: { filter: unknown[] } }).bool.filter;
  const terms = filter[2] as { terms: { event_id: number[] } };
  expect(terms.terms.event_id).toHaveLength(250);
  expect(terms.terms.event_id[0]).toBe(5001);
  expect(terms.terms.event_id[249]).toBe(5250);
  expect(result.occurrences[0]).toMatchObject({
    id: 'occ-250',
    event_id: 5250,
    audiences: ['general_public'],
    event_types: ['talk'],
  });
});

it('handles the exact 1,000-event ceiling and rejects 1,001 or mid-pagination growth past 1,000', async () => {
  const fetchMax = installAicService(
    routedFetch({
      [EVENTS_SEARCH]: behindFirewall(
        numberedSearch(1000, (n) => ({
          id: 1000 + n,
          is_free: true,
          is_member_exclusive: false,
          is_registration_required: false,
          audience_id: 3,
          event_type_id: 5,
        })),
      ),
      [SEARCH]: behindFirewall(
        jsonResponder(searchEnvelope([{ ...occurrence, id: 'occ-1000', event_id: 2000 }])),
      ),
      [HOURS]: schedule,
    }),
  );
  const atLimit = await loadEventRecords(
    { page: 1, limit: 10, audience: 'general_public' },
    createMockContext(),
  );
  expect(atLimit.occurrences).toHaveLength(1);
  expect(
    fetchMax.mock.calls.filter(([url]) => new URL(url).pathname === EVENTS_SEARCH),
  ).toHaveLength(10);

  // Page 1 reports > 1,000 -> fails immediately after 1 request.
  const fetchOver = installAicService(
    routedFetch({
      [EVENTS_SEARCH]: jsonResponder(searchEnvelope([{ id: 1 }], 1001)),
    }),
  );
  const err = await rejection(
    loadEventRecords(
      { page: 1, limit: 10, audience: 'families', event_type: 'class' },
      createMockContext(),
    ),
  );
  expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  expect(err.data?.retryable).toBe(false);
  expect(err.message).toContain('1,000');
  expect(fetchOver).toHaveBeenCalledTimes(1);

  // Mid-pagination growth from 150 to 1,001 -> fails on page 2 without fetching page 3.
  const fetchGrowing = installAicService(
    scriptedFetch(
      jsonResponder(
        searchEnvelope(
          Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })),
          150,
        ),
      ),
      jsonResponder(searchEnvelope([{ id: 101 }], 1001)),
    ),
  );
  const growErr = await rejection(
    loadEventRecords({ page: 1, limit: 10, audience: 'families' }, createMockContext()),
  );
  expect(growErr.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  expect(growErr.data?.retryable).toBe(false);
  expect(fetchGrowing).toHaveBeenCalledTimes(2);
});

it('propagates errors and cancellation during /events/search page 1 and page 2, and rejects malformed envelopes', async () => {
  // Page 2 failure fails the whole call without calling occurrences or hours.
  const fetchFail = installAicService(
    scriptedFetch(
      jsonResponder(
        searchEnvelope(
          Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })),
          150,
        ),
      ),
      jsonResponder({}, 500),
    ),
  );
  const failErr = await rejection(
    loadEventRecords({ page: 1, limit: 10, audience: 'families' }, createMockContext()),
  );
  expect(failErr.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  expect(fetchFail.mock.calls.every(([url]) => new URL(url).pathname === EVENTS_SEARCH)).toBe(true);

  // Cancellation during page 2 rethrows the caller's AbortError.
  const controller = new AbortController();
  const stop = new DOMException('cancelled on page 2', 'AbortError');
  installAicService(
    scriptedFetch(
      jsonResponder(
        searchEnvelope(
          Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })),
          150,
        ),
      ),
      (url, init) => {
        controller.abort(stop);
        return hangingResponder(url, init);
      },
    ),
  );
  await expect(
    loadEventRecords(
      { page: 1, limit: 10, audience: 'families' },
      createMockContext({ signal: controller.signal }),
    ),
  ).rejects.toBe(stop);

  // Malformed /events/search envelope is rejected before caching and retried cleanly.
  const fetchMalformed = installAicService(
    scriptedFetch(
      jsonResponder(searchEnvelope([{ id: 'bad' }], 1)),
      jsonResponder(searchEnvelope([], 0)),
      schedule,
    ),
  );
  const recovered = await loadEventRecords(
    { page: 1, limit: 10, audience: 'families' },
    createMockContext(),
  );
  expect(recovered.occurrences).toEqual([]);
  expect(fetchMalformed.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    EVENTS_SEARCH,
    EVENTS_SEARCH,
    HOURS,
  ]);
});

it('skips /events/search when date_to is before Chicago today', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));
  const fetch = installAicService(
    routedFetch({
      [SEARCH]: jsonResponder(searchEnvelope([], 0)),
      [HOURS]: schedule,
    }),
  );
  const result = await loadEventRecords(
    { page: 1, limit: 10, audience: 'families', date_to: '2026-11-02' },
    createMockContext(),
  );
  expect(result.occurrences).toEqual([]);
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([SEARCH, HOURS]);
});

it('sheds supplemental /events?ids= and /hours as secondary past 12s cooldown while standalone primary loadHours waits and succeeds', async () => {
  vi.useFakeTimers();
  const releaseSearch = Promise.withResolvers<void>();
  let soundCalls = 0;
  let eventsCalls = 0;
  let hoursCalls = 0;
  const fetch = routedFetch({
    [SEARCH]: async (url, init) => {
      await releaseSearch.promise;
      return primary(url, init);
    },
    '/api/v1/mobile-sounds/search': (url, init) => {
      soundCalls += 1;
      if (soundCalls === 1) return jsonResponder({}, 429, { 'retry-after': '15' })(url, init);
      return jsonResponder(searchEnvelope([], 0))(url, init);
    },
    [EVENTS]: (url, init) => {
      eventsCalls += 1;
      return parents(url, init);
    },
    [HOURS]: (url, init) => {
      hoursCalls += 1;
      return schedule(url, init);
    },
  });
  initAicService({
    contact: TEST_CONTACT,
    version: TEST_VERSION,
    fetch,
    retry: { baseDelayMs: 0 },
  });

  // Start occurrence search (held at releaseSearch) and trigger a 15s pacer cooldown on another primary route.
  const searchPending = loadEventRecords({ page: 1, limit: 10 }, createMockContext());
  const soundPending = getAicService().searchMobileSounds(
    { query: 'monet', limit: 1, page: 1 },
    createMockContext(),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(soundCalls).toBe(1);

  // Release occurrence search while the 15s cooldown is active:
  // both supplemental /events?ids= and /hours shed immediately as secondary (cooldown 15s > LINKED_LOAD_MAX_WAIT_MS 12s).
  releaseSearch.resolve();
  const page = await searchPending;
  expect(page.occurrences).toHaveLength(1);
  expect(page).not.toHaveProperty('hours');
  expect(page.notices).toEqual([
    'Event details could not be loaded. Call artic_find_events again to retry.',
    'Hours could not be loaded. Call artic_find_events again to retry.',
  ]);
  expect(eventsCalls).toBe(0);
  expect(hoursCalls).toBe(0);

  // Standalone primary loadHours(ctx) (limit: 0) waits through the same 15s cooldown and succeeds.
  const primaryHoursPending = loadHours(createMockContext());
  await vi.advanceTimersByTimeAsync(15_000);
  const [hoursResult] = await Promise.all([primaryHoursPending, soundPending]);
  expect(hoursResult.hours.weekdays[0]?.public_open).toBe('09:05');
  expect(hoursCalls).toBe(1);
});

it('rethrows RequestCancelled on service disposal during supplemental /events and /hours instead of degrading', async () => {
  vi.useFakeTimers();
  const pacer = createPacer({ name: 'aic-test-events-dispose', minStartGapMs: 7_000 });
  const fetch = routedFetch({
    [SEARCH]: primary,
    [EVENTS]: parents,
    [HOURS]: schedule,
  });
  initAicService({ contact: TEST_CONTACT, version: TEST_VERSION, fetch, pacer });
  const pending = loadEventRecords(input, createMockContext());
  await vi.advanceTimersByTimeAsync(1_000);
  // Dispose while supplemental fetches are queued in the pacer / secondary queue, with an unaborted caller signal.
  disposeAicService();
  const err = await rejection(pending);
  expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
});
