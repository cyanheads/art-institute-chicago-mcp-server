/**
 * @fileoverview Chicago calendar, public visibility, booking details and hours on both MCP surfaces.
 * @module tests/tools/find-events.tool.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findEvents } from '@/mcp-server/tools/definitions/find-events.tool.js';
import { disposeAicService } from '@/services/aic/aic-service.js';
import {
  byIdsResponder,
  idsOf,
  jsonResponder,
  numberedSearch,
  type Responder,
  routedFetch,
  searchCallOf,
  urlOfCall,
} from '../fixtures/aic-service-kit.js';
import {
  errorOf,
  installAicService,
  structuredOf,
  type ToolRun,
  textOf,
  UPSTREAM_FAILURES,
} from '../fixtures/aic-tool-kit.js';
import { envelope, searchEnvelope } from '../fixtures/aic-upstream.js';
import { markdownHtml, markdownText } from '../fixtures/markdown.js';

const SEARCH = '/api/v1/event-occurrences/search';
const EVENTS = '/api/v1/events';
const EVENTS_SEARCH = '/api/v1/events/search';
const HOURS = '/api/v1/hours';
const license = 'Noncommercial educational and personal use. Retain [all] *notices*.';
const citation =
  'Events and hours © Art Institute of Chicago and third parties, https://www.artic.edu/terms';
const hours = {
  monday_is_closed: false,
  monday_public_open: 'PT9H05M',
  monday_member_close: 'PT9H05M',
  tuesday_is_closed: true,
  wednesday_is_closed: false,
  wednesday_public_open: 'PT11H00M',
  wednesday_public_close: 'PT17H00M',
  wednesday_member_open: 'PT10H00M',
  wednesday_member_close: 'PT11H00M',
  thursday_is_closed: false,
  thursday_public_open: 'PT25H00M',
  friday_is_closed: true,
  friday_public_open: 'PT10H01M',
  friday_member_close: 'PT11H01M',
  saturday_public_open: 'PT10H02M',
  sunday_is_closed: true,
  summary: 'Wednesday closed',
  updated_at: '2026-12-28T10:10:04-06:00',
  additional_text: '<p>Holiday hours &amp; notices</p>',
};
const row = (n: number) => ({
  id: String(n),
  event_id: n,
  start_at: '2027-01-14T18:00:00-06:00',
  is_private: false,
});
const schedule = jsonResponder(envelope([hours], { license }));
const page = (data: unknown[], total = data.length) =>
  jsonResponder(searchEnvelope(data, total, { license }));
const flags = byIdsResponder((id) => ({
  id,
  is_member_exclusive: id === 6611 || id === 6633,
  is_free: false,
  is_registration_required: id !== 6631,
}));

function serve(search: Responder, parents = flags, weekly = schedule, eventSearch?: Responder) {
  return installAicService(
    routedFetch({
      [SEARCH]: search,
      [EVENTS]: parents,
      [HOURS]: weekly,
      ...(eventSearch ? { [EVENTS_SEARCH]: eventSearch } : {}),
    }),
  );
}
const run = (input: Record<string, unknown> = {}) => runToolContract(findEvents, input);
function checkLicense(result: ToolRun) {
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({
    license_text: license,
    source_citation: citation,
  });
  expect(markdownText(textOf(result))).toContain(license);
  expect(markdownText(textOf(result))).toContain(citation);
}
function checkNotice(result: ToolRun, fragment: string) {
  expect(structuredOf<{ notice: string }>(result).notice).toContain(fragment);
  expect(
    result.content.some((block) => block.type === 'text' && block.text.includes(fragment)),
  ).toBe(true);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));
});
afterEach(() => {
  disposeAicService();
  vi.useRealTimers();
});

describe('Chicago occurrence search', () => {
  it('advertises calendar dates for both bounds', () => {
    expect(z.toJSONSchema(findEvents.input, { io: 'input' })).toMatchObject({
      properties: { date_from: { format: 'date' }, date_to: { format: 'date' } },
    });
  });
  it('keeps a late lecture and requests a deterministic public page with a local exclusive upper bound', async () => {
    const fetch = serve(page([row(1)]));
    const result = await run({
      query: ' the family & art ',
      date_from: ' 2027-01-14 ',
      date_to: '2027-01-14',
      page: '1',
      limit: ' 10 ',
    });
    checkLicense(result);
    expect(searchCallOf(fetch).body).toEqual({
      fields:
        'id,event_id,title,start_at,end_at,is_private,is_ticketed,location,description,button_url,button_caption,is_sales_button_hidden',
      page: 1,
      limit: 10,
      preference: 'aic',
      sort: [{ start_at: 'asc' }, { id: 'asc' }],
      query: {
        bool: {
          must: [{ simple_query_string: { query: 'family art', default_operator: 'and' } }],
          filter: [
            { term: { is_private: false } },
            {
              range: {
                start_at: { gte: '2027-01-14', lt: '2027-01-15', time_zone: 'America/Chicago' },
              },
            },
          ],
        },
      },
    });
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      shown: 1,
      cap: 10,
      occurrences: [{ id: '1', event_id: 1, start_at: '2027-01-14T18:00:00-06:00' }],
    });
    expect(textOf(result)).toContain('2027-01-14T18:00:00-06:00');
  });

  it.each([
    ['2027-03-14T06:00:00Z', '2027-03-13', '2027-03-14', '2027-03-15'],
    ['2027-03-15T05:00:00Z', '2027-03-14', '2027-03-15', '2027-03-16'],
    ['2027-11-07T05:00:00Z', '2027-11-06', '2027-11-07', '2027-11-08'],
    ['2027-11-08T06:00:00Z', '2027-11-07', '2027-11-08', '2027-11-09'],
    ['2028-02-29T06:00:00Z', '2028-02-28', '2028-02-29', '2028-03-01'],
  ])(
    'changes the cached date at Chicago midnight %s',
    async (instant, yesterday, today, tomorrow) => {
      const fetch = serve(page([]));
      vi.setSystemTime(Date.parse(instant) - 1);
      await run({ query: ' ', date_from: '', date_to: today, page: '', limit: '' });
      vi.setSystemTime(Date.parse(instant));
      const result = await run({ query: '*', date_to: today });
      checkNotice(result, 'query *');
      for (const [index, gte] of [
        [0, yesterday],
        [2, today],
      ] as const) {
        const body = searchCallOf(fetch, index).body;
        expect(body.query).toEqual({
          bool: {
            filter: [
              { term: { is_private: false } },
              { range: { start_at: { gte, lt: tomorrow, time_zone: 'America/Chicago' } } },
            ],
          },
        });
      }
    },
  );

  it.each([
    [{ date_from: '2026-11-01', date_to: '2026-11-02' }, 'in the past'],
    [{ date_to: '2026-11-02' }, 'in the past'],
    [{ date_from: '2099-01-01' }, 'published'],
    [{ query: 'no such lecture' }, 'fewer words'],
  ])('distinguishes empty results for %o', async (input, hint) => {
    const fetch = serve(page([]));
    const result = await run(input);
    expect(fetch).toHaveBeenCalledTimes(2);
    checkLicense(result);
    checkNotice(result, hint);
    expect(result.structuredContent).toMatchObject({
      totalCount: 0,
      shown: 0,
      occurrences: [],
      has_more: false,
    });
    if ('query' in input)
      expect(structuredOf<{ notice: string }>(result).notice).not.toContain('published');
  });

  it('distinguishes an exhausted page from a gap in the calendar', async () => {
    serve(page([], 2));
    const result = await run({ page: 2 });
    checkNotice(result, 'lower page');
    expect(structuredOf<{ notice: string }>(result).notice).not.toContain('published');
  });

  it('counts repeated events, batches distinct parents and keeps the booking note independent of the flags', async () => {
    const fetch = serve(
      page([
        row(6611),
        row(6633),
        {
          ...row(6631),
          is_ticketed: true,
          title: 'Teen <em>Studio</em>',
          location: 'Room &amp; Studio',
          end_at: '2027-01-14T19:30:00-06:00',
          button_caption: '<p>Free, registration required<br>Read on.</p>',
          description:
            '<p>[Register](bad) <a href="/visit">Visit</a> <a href="javascript:bad">us</a></p>',
          is_sales_button_hidden: false,
          button_url: 'https://sales.artic.edu/event?q=a&b=c',
        },
        {
          ...row(7777),
          event_id: 6631,
          is_sales_button_hidden: true,
          button_url: 'https://hidden.test',
        },
        {
          ...row(8888),
          event_id: 6631,
          is_sales_button_hidden: false,
          button_url: 'javascript:alert(1)',
        },
        { ...row(9999), event_id: 6631, button_url: 'https://unknown.test' },
      ]),
    );
    const result = await run();
    checkLicense(result);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(idsOf(urlOfCall(fetch, 1))).toEqual([6611, 6633, 6631]);
    expect(result.structuredContent).toMatchObject({
      totalCount: 6,
      shown: 6,
      occurrences: [
        { event_id: 6611, is_member_exclusive: true },
        { event_id: 6633, is_member_exclusive: true },
        {
          event_id: 6631,
          is_registration_required: false,
          is_member_exclusive: false,
          is_free: false,
          is_ticketed: true,
          title: 'Teen Studio',
          location: 'Room & Studio',
          button_caption: 'Free, registration required\nRead on.',
          button_url: 'https://sales.artic.edu/event?q=a&b=c',
          description: '[Register](bad) Visit (https://www.artic.edu/visit) us',
        },
        { id: '7777', event_id: 6631 },
        { id: '8888' },
        { id: '9999' },
      ],
    });
    const text = markdownText(textOf(result));
    for (const phrase of [
      '6611',
      '6633',
      'Members only: yes',
      'Registration required: no',
      'Free: no',
      'Ticketed: yes',
      'Teen Studio',
      'Room & Studio',
      'Free, registration required',
      'Read on.',
      '2027-01-14T19:30:00-06:00',
      'Visit (https://www.artic.edu/visit) us',
    ])
      expect(text).toContain(phrase);
    expect(markdownHtml(textOf(result)).match(/<a href="[^"]+"/g)).toEqual([
      '<a href="https://sales.artic.edu/event?q=a&amp;b=c"',
    ]);
    expect(JSON.stringify(result)).not.toMatch(/hidden\.test|unknown\.test|javascript:/);
  });

  it('retains paging through a crossing page with the applied limit', async () => {
    const fetch = serve(numberedSearch(1001, row));
    const first = await run({ page: 83, limit: 12 });
    expect(first.structuredContent).toMatchObject({
      next_page: 84,
      shown: 12,
      cap: 12,
      totalCount: 1001,
    });
    checkNotice(first, 'page 84');
    const last = await run({ page: 84, limit: 12 });
    expect(last.structuredContent).toMatchObject({
      shown: 4,
      cap: 12,
      truncated: true,
      has_more: true,
      totalCount: 1001,
    });
    expect(last.structuredContent).not.toHaveProperty('next_page');
    checkNotice(last, 'shorter than the limit of 12');
    expect(searchCallOf(fetch, 3).body).toMatchObject({ from: 996, limit: 4 });
    const clamped = await run({ page: 2, limit: 5000 });
    expect(clamped.structuredContent).toMatchObject({ shown: 100, cap: 100, totalCount: 1001 });
    checkNotice(clamped, 'Applied limit 100');
  });

  it('clamps an earlier date_from to Chicago today and omits lt for 9999-12-31', async () => {
    const fetch = serve(page([row(1)]));
    const result = await run({ date_from: '2026-11-01', date_to: '9999-12-31' });
    checkLicense(result);
    checkNotice(result, 'The calendar starts today (2026-12-28 in Chicago).');
    expect(searchCallOf(fetch).body.query).toEqual({
      bool: {
        filter: [
          { term: { is_private: false } },
          { range: { start_at: { gte: '2026-12-28', time_zone: 'America/Chicago' } } },
        ],
      },
    });
  });
});

describe('current hours', () => {
  it('loads only hours and honors closures over stale times or summaries', async () => {
    const fetch = serve(page([]));
    const result = await run({ limit: '0', page: '12', query: 'family' });
    checkLicense(result);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new URL(urlOfCall(fetch)).pathname).toBe(HOURS);
    for (const field of [
      'occurrences',
      'totalCount',
      'truncated',
      'cap',
      'shown',
      'has_more',
      'next_page',
      'page',
    ]) {
      expect(result.structuredContent).not.toHaveProperty(field);
    }
    expect(structuredOf<{ hours: unknown }>(result).hours).toEqual({
      weekdays: [
        { weekday: 'monday', is_closed: false, public_open: '09:05', member_close: '09:05' },
        { weekday: 'tuesday', is_closed: true },
        {
          weekday: 'wednesday',
          is_closed: false,
          public_open: '11:00',
          public_close: '17:00',
          member_open: '10:00',
          member_close: '11:00',
        },
        { weekday: 'thursday', is_closed: false },
        { weekday: 'friday', is_closed: true },
        { weekday: 'saturday' },
        { weekday: 'sunday', is_closed: true },
      ],
      additional_text: 'Holiday hours & notices',
      updated_at: '2026-12-28T10:10:04-06:00',
    });
    checkNotice(result, 'later dates may differ');
    const text = markdownText(textOf(result));
    for (const value of [
      '09:05',
      '11:00',
      '17:00',
      '10:00',
      'Holiday hours & notices',
      '2026-12-28T10:10:04-06:00',
    ])
      expect(text).toContain(value);
    expect(text).toMatch(/Friday.*closed/i);
    expect(text).toMatch(/Wednesday.*open/i);
    expect(text).toMatch(/Saturday.*unknown/i);
    expect(text).not.toMatch(/10:01|11:01|10:02|25:00|page|matches/i);
  });
});

describe('validation and failure surfaces', () => {
  it.each([
    [{ query: '? +' }, 'query_without_terms'],
    [{ date_from: '2027-03-01', date_to: '2027-02-28' }, 'invalid_date_range'],
    [{ page: 11, limit: 200 }, 'page_beyond_window'],
    [{ date_to: '2027-02-29' }, 'invalid_arguments'],
    [{ limit: -1 }, 'invalid_arguments'],
    [{ query: 'a'.repeat(201) }, 'invalid_arguments'],
  ])('rejects %o before I/O', async (input, reason) => {
    const fetch = serve(page([]));
    const result = await run(input);
    expect(fetch).not.toHaveBeenCalled();
    expect(errorOf(result).data.reason).toBe(reason);
    if (reason !== 'invalid_arguments')
      expect(textOf(result)).toContain(errorOf(result).data.recovery?.hint);
  });

  it.each([true, null, undefined, 'false'])(
    'rejects an entire unverified page with is_private %s and never caches it',
    async (is_private) => {
      const fetch = serve(page([row(1), { ...row(2), title: 'Sensitive', is_private }]));
      for (let i = 0; i < 2; i++) {
        const result = await run();
        expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(JSON.stringify(result)).not.toContain('Sensitive');
      }
      expect(fetch).toHaveBeenCalledTimes(6);
      expect(fetch.mock.calls.every(([url]) => new URL(url).pathname === SEARCH)).toBe(true);
    },
  );

  it.each(UPSTREAM_FAILURES.filter((test) => test.reason))(
    'propagates $name on either primary route',
    async ({ responder, reason, code }) => {
      const fetch = serve(responder, flags, responder);
      for (const limit of [10, 0]) {
        const result = await run({ limit });
        const error = errorOf(result);
        expect(error.code).toBe(code);
        expect(error.data.reason).toBe(reason);
        expect(error.data.recovery?.hint).toContain('artic_find_events');
        expect(textOf(result)).toContain(error.data.recovery?.hint);
      }
      expect(fetch.mock.calls.some(([url]) => new URL(url).pathname === EVENTS)).toBe(false);
    },
  );

  it('retains other flags when one parent is missing or sparse', async () => {
    serve(
      page([row(1), row(2), row(3)]),
      byIdsResponder((id) =>
        id === 1
          ? undefined
          : id === 2
            ? { id, is_free: false }
            : { id, is_free: true, is_member_exclusive: true, is_registration_required: false },
      ),
    );
    const result = await run();
    expect(structuredOf<{ occurrences: unknown[] }>(result).occurrences).toEqual([
      rowOutput(1),
      { ...rowOutput(2), is_free: false },
      {
        ...rowOutput(3),
        is_free: true,
        is_member_exclusive: true,
        is_registration_required: false,
      },
    ]);
    checkNotice(result, 'event 1');
    checkNotice(result, 'event 2');
  });

  it('degrades each secondary independently and retains the primary when both fail', async () => {
    const failed = jsonResponder({}, 503);
    for (const [events, hours] of [
      [true, false],
      [false, true],
      [true, true],
    ] as const) {
      serve(page([row(1)]), events ? failed : flags, hours ? failed : schedule);
      const result = await run();
      checkLicense(result);
      expect(result.structuredContent).toMatchObject({ totalCount: 1, shown: 1 });
      if (events) {
        checkNotice(result, 'Event details could not be loaded');
        expect(structuredOf<{ occurrences: unknown[] }>(result).occurrences).toEqual([
          rowOutput(1),
        ]);
      } else
        expect(structuredOf<{ occurrences: unknown[] }>(result).occurrences).toMatchObject([
          { is_free: false },
        ]);
      if (hours) {
        checkNotice(result, 'Hours could not be loaded');
        expect(result.structuredContent).not.toHaveProperty('hours');
      } else expect(result.structuredContent).toHaveProperty('hours');
    }
  });
});

function rowOutput(id: number) {
  return { id: String(id), event_id: id, start_at: '2027-01-14T18:00:00-06:00' };
}

describe('audience and event_type filters and labels (#80)', () => {
  it('advertises audience and event_type enums and updated guidance across schemas and errors', () => {
    const inputSchema = z.toJSONSchema(findEvents.input, { io: 'input' });
    expect(inputSchema).toMatchObject({
      properties: {
        audience: {
          enum: [
            'families',
            'members',
            'general_public',
            'teens',
            'researchers',
            'educators',
            'luminary',
          ],
        },
        event_type: {
          enum: ['class', 'screening', 'special_event', 'talk', 'tour'],
        },
      },
    });
    const queryDesc =
      (inputSchema.properties as Record<string, { description?: string }>).query?.description ?? '';
    expect(findEvents.description).toContain('audience');
    expect(findEvents.description).toContain('families');
    expect(findEvents.description).not.toContain('query family');
    expect(queryDesc).not.toContain('family');

    const errorMap = new Map((findEvents.errors ?? []).map((entry) => [entry.reason, entry]));
    expect(errorMap.get('query_without_terms')?.recovery).not.toContain('family');
    expect(errorMap.get('page_beyond_window')?.recovery).toContain('audience');
    expect(errorMap.get('page_beyond_window')?.recovery).toContain('event_type');
    expect(errorMap.get('upstream_rejected_query')?.recovery).toContain('audience');
    expect(errorMap.get('upstream_rejected_query')?.recovery).toContain('event_type');
  });

  it.each([
    [{ audience: 'kids' }],
    [{ event_type: 'concert' }],
    [{ audience: 'FAMILIES' }],
    [{ event_type: 'CLASS' }],
    [{ audience: 'kids', limit: 0 }],
    [{ event_type: 'concert', limit: 0 }],
  ])('rejects invalid filter input %o before I/O', async (input) => {
    const fetch = serve(page([]), flags, schedule, page([]));
    const result = await run(input);
    expect(fetch).not.toHaveBeenCalled();
    expect(errorOf(result).data.reason).toBe('invalid_arguments');
  });

  it('fetches hours alone at limit 0 when valid audience and event_type filters are passed', async () => {
    const fetch = serve(page([]), flags, schedule, page([]));
    const result = await run({ audience: 'families', event_type: 'class', limit: 0 });
    checkLicense(result);
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([HOURS]);
    expect(result.structuredContent).not.toHaveProperty('occurrences');
  });

  it('treats blank audience and event_type strings as unset and skips /events/search', async () => {
    const fetch = serve(page([row(1)]));
    const result = await run({ audience: '   ', event_type: '' });
    checkLicense(result);
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([SEARCH, EVENTS, HOURS]);
  });

  it('filters by audience and event_type, reuses /events/search rows, skips /events?ids=, and renders labels on both surfaces', async () => {
    const familyEvents = page([
      {
        id: 6570,
        event_type_id: 1,
        alt_event_type_ids: [],
        audience_id: 3,
        alt_audience_ids: [1, 4],
        is_registration_required: false,
        is_member_exclusive: false,
        is_free: true,
      },
      {
        id: 6646,
        event_type_id: 1,
        alt_event_type_ids: [4, 1, 42],
        audience_id: 1,
        alt_audience_ids: [3, 7],
        is_registration_required: false,
        is_member_exclusive: false,
        is_free: true,
      },
    ]);
    const occurrences = page([
      { ...row(100), event_id: 6570, title: 'Holiday Art Making: Cocoa and Crafts' },
      { ...row(101), event_id: 6646, title: "The Artist's Studio: Pattern Portals" },
    ]);
    const fetch = serve(occurrences, flags, schedule, familyEvents);
    const result = await run({
      audience: 'families',
      event_type: 'class',
      query: 'studio',
      date_from: '2027-01-01',
      date_to: '2027-01-31',
    });
    checkLicense(result);
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      EVENTS_SEARCH,
      SEARCH,
      HOURS,
    ]);
    expect(searchCallOf(fetch, 1).body.query).toEqual({
      bool: {
        must: [{ simple_query_string: { query: 'studio', default_operator: 'and' } }],
        filter: [
          { term: { is_private: false } },
          {
            range: {
              start_at: { gte: '2027-01-01', lt: '2027-02-01', time_zone: 'America/Chicago' },
            },
          },
          { terms: { event_id: [6570, 6646] } },
        ],
      },
    });
    expect(result.structuredContent).toMatchObject({
      totalCount: 2,
      shown: 2,
      occurrences: [
        {
          id: '100',
          event_id: 6570,
          audiences: ['general_public', 'families', 'teens'],
          event_types: ['class'],
          is_free: true,
          is_member_exclusive: false,
          is_registration_required: false,
        },
        {
          id: '101',
          event_id: 6646,
          audiences: ['families', 'general_public'],
          event_types: ['class', 'special_event'],
          is_free: true,
          is_member_exclusive: false,
          is_registration_required: false,
        },
      ],
    });
    const rendered = markdownText(textOf(result));
    expect(rendered).toContain('Audiences: general_public, families, teens');
    expect(rendered).toContain('Audiences: families, general_public');
    expect(rendered).toContain('Event types: class, special_event');
  });

  it('returns audiences and event_types on unfiltered searches and omits unmapped or degraded values', async () => {
    const parentDetails = byIdsResponder((id) =>
      id === 1
        ? {
            id,
            is_free: true,
            is_member_exclusive: false,
            is_registration_required: false,
            audience_id: 8,
            alt_audience_ids: [2, 8],
            event_type_id: 4,
            alt_event_type_ids: [5],
          }
        : {
            id,
            is_free: true,
            is_member_exclusive: false,
            is_registration_required: false,
            audience_id: 7,
            alt_audience_ids: [42],
            event_type_id: 0,
            alt_event_type_ids: [2],
          },
    );
    serve(page([row(1), row(2)]), parentDetails);
    const result = await run();
    checkLicense(result);
    const [first, second] = structuredOf<{ occurrences: Record<string, unknown>[] }>(
      result,
    ).occurrences;
    expect(first).toMatchObject({
      audiences: ['luminary', 'members'],
      event_types: ['special_event', 'talk'],
    });
    expect(second).not.toHaveProperty('audiences');
    expect(second).not.toHaveProperty('event_types');
    const rendered = markdownText(textOf(result));
    expect(rendered).toContain('Audiences: luminary, members');
    expect(rendered).toContain('Event types: special_event, talk');

    serve(page([row(1)]), jsonResponder({}, 503));
    const degraded = await run();
    checkLicense(degraded);
    const [only] = structuredOf<{ occurrences: Record<string, unknown>[] }>(degraded).occurrences;
    expect(only).not.toHaveProperty('audiences');
    expect(only).not.toHaveProperty('event_types');
    expect(markdownText(textOf(degraded))).not.toContain('Audiences:');
    expect(markdownText(textOf(degraded))).not.toContain('Event types:');
    checkNotice(degraded, 'Event details could not be loaded');
  });

  it('short-circuits /event-occurrences/search on 0 matched events and emits filter-specific zero-hit notices without claiming none are published', async () => {
    const fetch = serve(page([row(1)]), flags, schedule, page([]));
    const byAudience = await run({ audience: 'researchers' });
    checkLicense(byAudience);
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([EVENTS_SEARCH, HOURS]);
    expect(byAudience.structuredContent).toMatchObject({
      totalCount: 0,
      shown: 0,
      occurrences: [],
      has_more: false,
    });
    expect(byAudience.structuredContent).toHaveProperty('hours');
    checkNotice(byAudience, 'audience "researchers"');
    expect(structuredOf<{ notice: string }>(byAudience).notice).not.toContain('published');

    const byType = await run({ event_type: 'screening' });
    checkNotice(byType, 'event_type "screening"');
    expect(structuredOf<{ notice: string }>(byType).notice).not.toContain('published');

    const byBoth = await run({ audience: 'families', event_type: 'screening' });
    checkNotice(byBoth, 'audience "families"');
    checkNotice(byBoth, 'event_type "screening"');
    expect(structuredOf<{ notice: string }>(byBoth).notice).not.toContain('published');

    const withStar = await run({ audience: 'researchers', query: '*' });
    checkNotice(withStar, 'query *');
    checkNotice(withStar, 'audience "researchers"');
    expect(structuredOf<{ notice: string }>(withStar).notice).not.toContain('fewer words');
    expect(structuredOf<{ notice: string }>(withStar).notice).not.toContain('published');
  });

  it('names query and active filters when events match but no occurrences match query or dates', async () => {
    const familyEvents = page([
      {
        id: 6646,
        event_type_id: 1,
        alt_event_type_ids: [],
        audience_id: 1,
        alt_audience_ids: [3],
        is_registration_required: false,
        is_member_exclusive: false,
        is_free: true,
      },
    ]);
    const fetch = serve(page([]), flags, schedule, familyEvents);
    const result = await run({ audience: 'families', query: 'ceramics' });
    checkLicense(result);
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      EVENTS_SEARCH,
      SEARCH,
      HOURS,
    ]);
    checkNotice(result, 'audience "families"');
    checkNotice(result, 'fewer words');
    expect(structuredOf<{ notice: string }>(result).notice).not.toContain('published');
  });

  it('skips /events/search and keeps the past-range notice when date_to is before Chicago today', async () => {
    const fetch = serve(page([]), flags, schedule, page([]));
    const result = await run({
      audience: 'families',
      event_type: 'class',
      date_to: '2026-11-02',
    });
    checkLicense(result);
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([SEARCH, HOURS]);
    checkNotice(result, 'in the past');
    expect(structuredOf<{ notice: string }>(result).notice).not.toContain('published');
    expect(structuredOf<{ notice: string }>(result).notice).not.toContain('audience "families"');
  });

  it('propagates /events/search upstream failures and fails cleanly above 1,000 matched events', async () => {
    for (const { responder, reason, code } of UPSTREAM_FAILURES.filter((entry) => entry.reason)) {
      const fetch = serve(page([row(1)]), flags, schedule, responder);
      const result = await run({ audience: 'families' });
      const error = errorOf(result);
      expect(error.code).toBe(code);
      expect(error.data.reason).toBe(reason);
      expect(error.data.recovery?.hint).toContain('artic_find_events');
      expect(fetch.mock.calls.every(([url]) => new URL(url).pathname === EVENTS_SEARCH)).toBe(true);
    }

    const fetch = serve(page([row(1)]), flags, schedule, page([{ id: 1, audience_id: 3 }], 1001));
    const overflow = await run({ audience: 'general_public' });
    const error = errorOf(overflow);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data.retryable).toBe(false);
    expect(error.message).toContain('1,000');
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([EVENTS_SEARCH]);
  });
});

describe('repeated program description deduplication (#81)', () => {
  it('documents per-page description deduplication in the output schema', () => {
    expect(z.toJSONSchema(findEvents.output)).toMatchObject({
      properties: {
        occurrences: {
          items: {
            properties: {
              description: {
                description:
                  'Program description in plain text. Given on the first row of each event_id on this page; later rows omit it when it is the same.',
              },
            },
          },
        },
      },
    });
  });

  it('omits repeated descriptions per event_id on both surfaces, preserves order of notices, and composes with #80 filters', async () => {
    const familyEvents = page([
      {
        id: 6646,
        event_type_id: 1,
        alt_event_type_ids: [],
        audience_id: 1,
        alt_audience_ids: [3],
        is_free: true,
        is_member_exclusive: false,
      },
    ]);
    const occurrences = page(
      [
        {
          ...row(1),
          event_id: 6646,
          title: "The Artist's Studio: Pattern Portals",
          description: '<p>Drop in to make patterns.</p>',
          button_caption: '<p>Free with admission</p>',
        },
        {
          ...row(2),
          event_id: 6646,
          title: "The Artist's Studio: Pattern Portals",
          description: '<div>Drop in to make   patterns.</div>',
          button_caption: '<p>Free with admission</p>',
        },
        {
          ...row(3),
          event_id: 6646,
          title: "The Artist's Studio: Pattern Portals",
          description: '<p>Special holiday session.</p>',
        },
      ],
      12,
    );
    serve(occurrences, flags, schedule, familyEvents);
    const result = await run({ audience: 'families', limit: 3 });
    checkLicense(result);
    const data = structuredOf<{ occurrences: Record<string, unknown>[]; notice: string }>(result);
    expect(data.occurrences).toMatchObject([
      {
        id: '1',
        event_id: 6646,
        description: 'Drop in to make patterns.',
        audiences: ['families', 'general_public'],
        event_types: ['class'],
        button_caption: 'Free with admission',
      },
      {
        id: '2',
        event_id: 6646,
        audiences: ['families', 'general_public'],
        event_types: ['class'],
        button_caption: 'Free with admission',
      },
      {
        id: '3',
        event_id: 6646,
        description: 'Special holiday session.',
        audiences: ['families', 'general_public'],
        event_types: ['class'],
      },
    ]);
    expect(data.occurrences[1]).not.toHaveProperty('description');

    const text = textOf(result);
    expect(text.match(/### Description/g)).toHaveLength(2);
    expect(markdownText(text)).toContain('Drop in to make patterns.');
    expect(markdownText(text)).toContain('Special holiday session.');

    const pagingIdx = data.notice.indexOf('More matches: call again with page 2.');
    const repeatIdx = data.notice.indexOf(
      'Repeated program descriptions are given once per page, on the first row of each event_id.',
    );
    const flagsIdx = data.notice.indexOf('Some booking flags are unknown for event 6646.');
    const hoursIdx = data.notice.indexOf(
      'Hours describe the current week only. Holidays and later dates may differ.',
    );
    expect(pagingIdx).toBeGreaterThanOrEqual(0);
    expect(repeatIdx).toBeGreaterThan(pagingIdx);
    expect(flagsIdx).toBeGreaterThan(repeatIdx);
    expect(hoursIdx).toBeGreaterThan(flagsIdx);
    checkNotice(
      result,
      'Repeated program descriptions are given once per page, on the first row of each event_id.',
    );
  });

  it.each([
    [
      'unique events sharing identical text',
      [
        { ...row(1), event_id: 10, description: '<p>Shared copy.</p>' },
        { ...row(2), event_id: 20, description: '<p>Shared copy.</p>' },
      ],
      {},
    ],
    [
      'same event with differing descriptions',
      [
        { ...row(1), event_id: 10, description: '<p>Session A.</p>' },
        { ...row(2), event_id: 10, description: '<p>Session B.</p>' },
      ],
      {},
    ],
    ['empty page', [], {}],
    ['hours alone (limit 0)', [], { limit: 0 }],
  ])('omits the repeated-description notice for %s', async (_label, rows, input) => {
    serve(page(rows));
    const result = await run(input);
    checkLicense(result);
    expect(structuredOf<{ notice?: string }>(result).notice ?? '').not.toContain(
      'Repeated program descriptions',
    );
  });
});
