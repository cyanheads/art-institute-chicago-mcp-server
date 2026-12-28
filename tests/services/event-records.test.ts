/**
 * @fileoverview The visitor calendar shares listing order, deadlines and cancellation with the collection.
 * @module tests/services/event-records.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { disposeAicService, getAicService, initAicService } from '@/services/aic/aic-service.js';
import { loadEventRecords, loadHours } from '@/services/aic/event-records.js';
import {
  barrier,
  byIdsResponder,
  hangingResponder,
  idsOf,
  jsonResponder,
  numberedSearch,
  routedFetch,
  scriptedFetch,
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
const HOURS = '/api/v1/hours';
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
