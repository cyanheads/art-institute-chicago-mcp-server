/**
 * @fileoverview Public event occurrences by Chicago day, their booking conditions and the museum's current week.
 * @module services/aic/event-records
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { TTL_MS } from './aic-client.js';
import { boolQuery, simpleQuery } from './aic-query.js';
import { getAicService } from './aic-service.js';
import { definedOnly, htmlField, httpUrl, nonEmpty, pageWindow } from './aic-text.js';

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
const EVENT_FIELDS = ['id', ...CONDITIONS].join(',');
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
export async function loadHours(ctx: Context) {
  ctx.signal.throwIfAborted();
  const {
    data: [row],
    info,
  } = await getAicService().client.request('/hours', {}, hoursListing, TTL_MS.search, ctx);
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

async function loadConditions(ids: number[], ctx: Context) {
  const conditions = new Map<number, BookingFlags>();
  const notices: string[] = [];
  if (!ids.length) return { conditions, notices };
  const { found, missing_ids } = await getAicService().client.getByIds(
    '/events',
    ids,
    EVENT_FIELDS,
    ctx,
  );
  if (missing_ids.length)
    notices.push(`No booking flags were returned for event ${missing_ids.join(', ')}.`);
  const incomplete: number[] = [];
  for (const row of found) {
    const flags: BookingFlags = {};
    for (const key of CONDITIONS) if (typeof row[key] === 'boolean') flags[key] = row[key];
    conditions.set(row.id, flags);
    if (Object.keys(flags).length !== CONDITIONS.length) incomplete.push(row.id);
  }
  if (incomplete.length)
    notices.push(`Some booking flags are unknown for event ${incomplete.join(', ')}.`);
  return { conditions, notices };
}

async function supplemental<T>(request: Promise<T>, name: string, ctx: Context) {
  try {
    return await request;
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (!(error instanceof McpError)) throw error;
    const notice = `${name} could not be loaded. Call artic_find_events again to retry.`;
    ctx.log.warning(notice, { code: error.code });
    return { notice };
  }
}

interface CalendarSearch {
  date_from?: string | undefined;
  date_to?: string | undefined;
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

/** Search first, then run both supplemental requests together under the shared pacer. */
export async function loadEventRecords(input: CalendarSearch, ctx: Context) {
  ctx.signal.throwIfAborted();
  const today = chicagoDay.format(Date.now());
  const from = input.date_from && input.date_from > today ? input.date_from : today;
  const to = input.date_to;
  const start_at = {
    gte: from,
    ...(to && to !== '9999-12-31' ? { lt: nextDay(to) } : {}),
    time_zone: ZONE,
  };
  const page = await getAicService().client.search(
    '/event-occurrences/search',
    {
      ...boolQuery(input.query ? [simpleQuery(input.query)] : [], [
        { term: { is_private: false } },
        { range: { start_at } },
      ]),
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
  const [events, weekly] = await Promise.all([
    supplemental(loadConditions(ids, ctx), 'Event details', ctx),
    supplemental(loadHours(ctx), 'Hours', ctx),
  ]);
  ctx.signal.throwIfAborted();
  const notices = 'notice' in events ? [events.notice] : events.notices;
  if ('notice' in weekly) notices.push(weekly.notice);
  const occurrences = page.data.map((row) =>
    definedOnly({
      id: row.id,
      event_id: row.event_id,
      title: htmlField(row.title),
      start_at: row.start_at,
      end_at: row.end_at ?? undefined,
      location: htmlField(row.location),
      description: htmlField(row.description),
      is_ticketed: typeof row.is_ticketed === 'boolean' ? row.is_ticketed : undefined,
      button_caption: htmlField(row.button_caption),
      button_url: row.is_sales_button_hidden === false ? httpUrl(row.button_url) : undefined,
      ...('conditions' in events ? events.conditions.get(row.event_id) : undefined),
    }),
  );
  return {
    occurrences,
    total: page.pagination.total,
    license_text: page.info.license_text,
    ...('hours' in weekly ? { hours: weekly.hours } : {}),
    notices,
    today,
  };
}
