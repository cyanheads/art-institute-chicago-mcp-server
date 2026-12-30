/**
 * @fileoverview Public event occurrences by Chicago day, their booking conditions and the museum's current week.
 * @module services/aic/event-records
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { type TimeLimits, TTL_MS } from './aic-client.js';
import { boolQuery, simpleQuery } from './aic-query.js';
import { getAicService, LINKED_LOAD_MAX_WAIT_MS } from './aic-service.js';
import {
  definedOnly,
  htmlField,
  httpUrl,
  integerList,
  nonEmpty,
  PAGE_MAX,
  pageWindow,
  SEARCH_WINDOW,
} from './aic-text.js';

/** Active museum audiences from the Art Institute website's Event model. */
export const EVENT_AUDIENCES = [
  'families',
  'members',
  'general_public',
  'teens',
  'researchers',
  'educators',
  'luminary',
] as const;
export type EventAudience = (typeof EVENT_AUDIENCES)[number];

/** Active museum event types from the Art Institute website's Event model. */
export const EVENT_TYPES = ['class', 'screening', 'special_event', 'talk', 'tour'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

const AUDIENCE_IDS: Record<EventAudience, number> = {
  families: 1,
  members: 2,
  general_public: 3,
  teens: 4,
  researchers: 5,
  educators: 6,
  luminary: 8,
};

const EVENT_TYPE_IDS: Record<EventType, number> = {
  class: 1,
  screening: 3,
  special_event: 4,
  talk: 5,
  tour: 6,
};

const AUDIENCE_BY_ID = new Map<number, EventAudience>(
  EVENT_AUDIENCES.map((label) => [AUDIENCE_IDS[label], label]),
);
const EVENT_TYPE_BY_ID = new Map<number, EventType>(
  EVENT_TYPES.map((label) => [EVENT_TYPE_IDS[label], label]),
);

const ZONE = 'America/Chicago';
const chicagoDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const WEEKDAYS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;
const OCCURRENCE_FIELDS =
  'id,event_id,title,start_at,end_at,is_private,is_ticketed,location,description,button_url,button_caption,is_sales_button_hidden';
const CONDITIONS = ['is_member_exclusive', 'is_free', 'is_registration_required'] as const;
type BookingFlags = Partial<Record<(typeof CONDITIONS)[number], boolean>>;
const EVENT_FIELDS = [
  'id',
  ...CONDITIONS,
  'audience_id',
  'alt_audience_ids',
  'event_type_id',
  'alt_event_type_ids',
].join(',');
const SUPPLEMENTAL_LIMITS: Partial<TimeLimits> = {
  maxWaitMs: LINKED_LOAD_MAX_WAIT_MS,
  priority: 'secondary',
};
const licenseInfo = z.looseObject({
  license_text: z.string().refine((text) => text.trim() !== ''),
});
const timestamp = z.iso.datetime({ offset: true });

/** Fail a malformed or non-public page before caching it. Dropping rows would falsify the total. */
const occurrenceSearch = z.looseObject({
  pagination: z.looseObject({ total: z.int().nonnegative() }),
  data: z.array(
    z.looseObject({
      id: z.string().refine((id) => id.trim() !== ''),
      event_id: z.int(),
      is_private: z.literal(false),
      start_at: timestamp,
      end_at: timestamp.nullish(),
    }),
  ),
  info: licenseInfo,
});

/** Parent events returned by `/events/search` when filtering by audience or event type. */
const eventSearch = z.looseObject({
  pagination: z.looseObject({ total: z.int().nonnegative() }),
  data: z.array(z.looseObject({ id: z.int() })),
  info: licenseInfo,
});

/** The current schedule is one row. A missing schedule is different from seven closed days. */
const hoursListing = z.looseObject({
  data: z.tuple([
    z
      .looseObject({})
      .refine((row) => WEEKDAYS.some((day) => typeof row[`${day}_is_closed`] === 'boolean')),
  ]),
  info: licenseInfo,
});

function clock(value: unknown) {
  if (typeof value !== 'string') return;
  const match = /^PT([01]?\d|2[0-3])H([0-5]?\d)M$/.exec(value);
  return match
    ?.slice(1)
    .map((part) => part.padStart(2, '0'))
    .join(':');
}

/** The closure flag overrides both the free-text summary and any stale times. */
export async function loadHours(ctx: Context, limits?: Partial<TimeLimits>) {
  ctx.signal.throwIfAborted();
  const {
    data: [row],
    info,
  } = await getAicService().client.request('/hours', {}, hoursListing, TTL_MS.search, ctx, limits);
  const weekdays = WEEKDAYS.map((weekday) => {
    const closed = row[`${weekday}_is_closed`];
    return definedOnly({
      weekday,
      is_closed: typeof closed === 'boolean' ? closed : undefined,
      public_open: closed === false ? clock(row[`${weekday}_public_open`]) : undefined,
      public_close: closed === false ? clock(row[`${weekday}_public_close`]) : undefined,
      member_open: closed === false ? clock(row[`${weekday}_member_open`]) : undefined,
      member_close: closed === false ? clock(row[`${weekday}_member_close`]) : undefined,
    });
  });
  return {
    license_text: info.license_text,
    hours: definedOnly({
      weekdays,
      additional_text: htmlField(row.additional_text),
      updated_at: nonEmpty(row.updated_at),
    }),
  };
}

interface EventDetails extends BookingFlags {
  audiences?: EventAudience[];
  event_types?: EventType[];
}

function eventLabels<T extends string>(
  primary: unknown,
  alternates: unknown,
  byId: ReadonlyMap<number, T>,
): T[] | undefined {
  const ids = [
    ...(typeof primary === 'number' && Number.isInteger(primary) ? [primary] : []),
    ...integerList(alternates),
  ];
  const seen = new Set<T>();
  for (const id of ids) {
    const label = byId.get(id);
    if (label !== undefined) seen.add(label);
  }
  return seen.size > 0 ? [...seen] : undefined;
}

function summarizeParentDetails(
  ids: readonly number[],
  rowsById: ReadonlyMap<number, Record<string, unknown>>,
) {
  const details = new Map<number, EventDetails>();
  const missing: number[] = [];
  const incomplete: number[] = [];
  for (const id of ids) {
    const row = rowsById.get(id);
    if (!row) {
      missing.push(id);
      continue;
    }
    const flags: BookingFlags = {};
    for (const key of CONDITIONS) if (typeof row[key] === 'boolean') flags[key] = row[key];
    if (Object.keys(flags).length !== CONDITIONS.length) incomplete.push(id);
    details.set(
      id,
      definedOnly({
        ...flags,
        audiences: eventLabels(row.audience_id, row.alt_audience_ids, AUDIENCE_BY_ID),
        event_types: eventLabels(row.event_type_id, row.alt_event_type_ids, EVENT_TYPE_BY_ID),
      }),
    );
  }
  const notices: string[] = [];
  if (missing.length)
    notices.push(`No booking flags were returned for event ${missing.join(', ')}.`);
  if (incomplete.length)
    notices.push(`Some booking flags are unknown for event ${incomplete.join(', ')}.`);
  return { details, notices };
}

async function loadEventDetails(ids: number[], ctx: Context) {
  if (!ids.length) return { details: new Map<number, EventDetails>(), notices: [] as string[] };
  const { found } = await getAicService().client.getByIds(
    '/events',
    ids,
    EVENT_FIELDS,
    ctx,
    SUPPLEMENTAL_LIMITS,
  );
  return summarizeParentDetails(ids, new Map(found.map((row) => [row.id, row])));
}

function eitherFieldClause(primaryField: string, alternateField: string, id: number) {
  return {
    bool: {
      should: [{ term: { [primaryField]: id } }, { term: { [alternateField]: id } }],
      minimum_should_match: 1,
    },
  };
}

/**
 * Page `/events/search` for upcoming events matching `audience` and/or `event_type`,
 * returning matched rows so callers reuse booking flags and labels without `/events?ids=`.
 */
async function findFilteredEvents(
  audience: EventAudience | undefined,
  eventType: EventType | undefined,
  today: string,
  ctx: Context,
) {
  const filter: unknown[] = [{ range: { end_date: { gte: today, time_zone: ZONE } } }];
  if (audience)
    filter.push(eitherFieldClause('audience_id', 'alt_audience_ids', AUDIENCE_IDS[audience]));
  if (eventType)
    filter.push(
      eitherFieldClause('event_type_id', 'alt_event_type_ids', EVENT_TYPE_IDS[eventType]),
    );

  const baseBody = {
    ...boolQuery([], filter),
    sort: [{ id: 'asc' }],
    fields: EVENT_FIELDS,
    limit: PAGE_MAX,
  };
  const rowsById = new Map<number, Record<string, unknown>>();
  let licenseText = '';
  let pageNumber = 1;
  let totalPages = 1;

  while (pageNumber <= totalPages) {
    ctx.signal.throwIfAborted();
    const response = await getAicService().client.search(
      '/events/search',
      { ...baseBody, page: pageNumber },
      eventSearch,
      TTL_MS.search,
      ctx,
    );
    const total = response.pagination.total;
    if (total > SEARCH_WINDOW) {
      const advice =
        audience && eventType
          ? 'Remove audience and event_type and search with query or dates instead.'
          : 'Narrow with both audience and event_type, or remove the filter and search with query or dates instead.';
      throw serviceUnavailable(
        `More than ${SEARCH_WINDOW} upcoming events (${total}) matched the filter, past the Art Institute API's 1,000-event search window. ${advice}`,
        { retryable: false, total },
      );
    }
    if (pageNumber === 1) licenseText = response.info.license_text;
    for (const row of response.data) rowsById.set(row.id, row);
    totalPages = Math.ceil(total / PAGE_MAX);
    if (response.data.length === 0) break;
    pageNumber += 1;
  }

  return {
    eventIds: [...rowsById.keys()],
    rowsById,
    license_text: licenseText,
  };
}

async function supplemental<T>(request: Promise<T>, name: string, ctx: Context) {
  try {
    return await request;
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (!(error instanceof McpError) || error.code === JsonRpcErrorCode.RequestCancelled) {
      throw error;
    }
    const notice = `${name} could not be loaded. Call artic_find_events again to retry.`;
    ctx.log.warning(notice, { code: error.code });
    return { notice };
  }
}

interface CalendarSearch {
  audience?: EventAudience | undefined;
  date_from?: string | undefined;
  date_to?: string | undefined;
  event_type?: EventType | undefined;
  limit: number;
  page: number;
  query?: string | undefined;
}

/** Advance the calendar label only. The index applies the Chicago offset at each midnight independently. */
function nextDay(date: string) {
  const day = new Date(date);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().split('T')[0];
}

/** Search first, then run any supplemental requests under the shared pacer. */
export async function loadEventRecords(input: CalendarSearch, ctx: Context) {
  ctx.signal.throwIfAborted();
  const today = chicagoDay.format(Date.now());
  const from = input.date_from && input.date_from > today ? input.date_from : today;
  const to = input.date_to;
  const isPastOnly = Boolean(to && to < today);
  const filtered =
    !isPastOnly && (input.audience !== undefined || input.event_type !== undefined)
      ? await findFilteredEvents(input.audience, input.event_type, today, ctx)
      : undefined;

  if (filtered && filtered.eventIds.length === 0) {
    ctx.signal.throwIfAborted();
    const weekly = await supplemental(loadHours(ctx, SUPPLEMENTAL_LIMITS), 'Hours', ctx);
    ctx.signal.throwIfAborted();
    return {
      occurrences: [],
      total: 0,
      license_text: filtered.license_text,
      ...('hours' in weekly ? { hours: weekly.hours } : {}),
      notices: 'notice' in weekly ? [weekly.notice] : [],
      today,
      omittedRepeatedDescriptions: false,
    };
  }

  const start_at = {
    gte: from,
    ...(to && to !== '9999-12-31' ? { lt: nextDay(to) } : {}),
    time_zone: ZONE,
  };
  const occurrenceFilters: unknown[] = [
    { term: { is_private: false } },
    { range: { start_at } },
    ...(filtered ? [{ terms: { event_id: filtered.eventIds } }] : []),
  ];
  const page = await getAicService().client.search(
    '/event-occurrences/search',
    {
      ...boolQuery(input.query ? [simpleQuery(input.query)] : [], occurrenceFilters),
      sort: [{ start_at: 'asc' }, { id: 'asc' }],
      fields: OCCURRENCE_FIELDS,
      ...pageWindow(input.page, input.limit).request,
    },
    occurrenceSearch,
    TTL_MS.search,
    ctx,
  );
  ctx.signal.throwIfAborted();
  const ids = [...new Set(page.data.map((row) => row.event_id))];
  const [events, weekly] = filtered
    ? [
        summarizeParentDetails(ids, filtered.rowsById),
        await supplemental(loadHours(ctx, SUPPLEMENTAL_LIMITS), 'Hours', ctx),
      ]
    : await Promise.all([
        supplemental(loadEventDetails(ids, ctx), 'Event details', ctx),
        supplemental(loadHours(ctx, SUPPLEMENTAL_LIMITS), 'Hours', ctx),
      ]);
  ctx.signal.throwIfAborted();
  const notices = 'notice' in events ? [events.notice] : events.notices;
  if ('notice' in weekly) notices.push(weekly.notice);
  const firstDescriptions = new Map<number, string>();
  let omittedRepeatedDescriptions = false;
  const occurrences = page.data.map((row) => {
    let description = htmlField(row.description);
    if (description !== undefined) {
      const first = firstDescriptions.get(row.event_id);
      if (first === undefined) firstDescriptions.set(row.event_id, description);
      else if (description === first) {
        description = undefined;
        omittedRepeatedDescriptions = true;
      }
    }
    return definedOnly({
      id: row.id,
      event_id: row.event_id,
      title: htmlField(row.title),
      start_at: row.start_at,
      end_at: row.end_at ?? undefined,
      location: htmlField(row.location),
      description,
      is_ticketed: typeof row.is_ticketed === 'boolean' ? row.is_ticketed : undefined,
      button_caption: htmlField(row.button_caption),
      button_url: row.is_sales_button_hidden === false ? httpUrl(row.button_url) : undefined,
      ...('details' in events ? events.details.get(row.event_id) : undefined),
    });
  });
  return {
    occurrences,
    total: page.pagination.total,
    license_text: page.info.license_text,
    ...('hours' in weekly ? { hours: weekly.hours } : {}),
    notices,
    today,
    omittedRepeatedDescriptions,
  };
}
