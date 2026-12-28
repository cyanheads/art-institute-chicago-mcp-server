/**
 * @fileoverview artic_find_events lists public program dates and the museum's current opening hours.
 * @module mcp-server/tools/definitions/find-events.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  blankAsUnset,
  calendarDate,
  classifyQuery,
  inlineSafe,
  inlineText,
  numberInput,
  PAGE_MAX,
  pageInfo,
  pageWindow,
  printableUrl,
  quoteBlock,
  SEARCH_WINDOW,
  windowNotices,
} from '@/services/aic/aic-text.js';
import { loadEventRecords, loadHours } from '@/services/aic/event-records.js';
import { titleText, yesNo } from '../artwork-output.js';
import { clampNotice, limitInput } from '../result-limit.js';

const SOURCE_CITATION =
  'Events and hours © Art Institute of Chicago and third parties, https://www.artic.edu/terms';
const HOURS_NOTICE = 'Hours describe the current week only. Holidays and later dates may differ.';

const occurrence = z.object({
  id: z.string().describe('Identifier of this individual occurrence.'),
  event_id: z.number().describe('Museum event ID, shared by repeat dates.'),
  title: z.string().optional().describe('Program title when recorded.'),
  start_at: z.string().describe('Start time with UTC offset.'),
  end_at: z.string().optional().describe('End time with UTC offset, when recorded.'),
  location: z.string().optional().describe('Venue or meeting point when recorded.'),
  description: z.string().optional().describe('Program description in plain text.'),
  is_ticketed: z.boolean().optional().describe('Whether this occurrence is ticketed, when known.'),
  button_caption: z
    .string()
    .optional()
    .describe('Booking note for this date. Check it even when an event flag says otherwise.'),
  button_url: z.string().optional().describe('Booking link when the museum shows it.'),
  is_member_exclusive: z
    .boolean()
    .optional()
    .describe('Whether the event is members only, when known.'),
  is_free: z
    .boolean()
    .optional()
    .describe('Free event flag when known. Admission or membership may still be required.'),
  is_registration_required: z
    .boolean()
    .optional()
    .describe('Registration flag when known. The booking note can give different instructions.'),
});
const day = z.object({
  weekday: z.string().describe('Day of the week in Chicago.'),
  is_closed: z
    .boolean()
    .optional()
    .describe('Closed when true, open when false, unknown when absent.'),
  public_open: z.string().optional().describe('Start of public hours, Chicago HH:MM.'),
  public_close: z.string().optional().describe('End of public hours, Chicago HH:MM.'),
  member_open: z.string().optional().describe('Start of member hours, Chicago HH:MM.'),
  member_close: z.string().optional().describe('End of member hours, Chicago HH:MM.'),
});

function occurrenceLines(event: z.infer<typeof occurrence>) {
  const lines = [
    '',
    `## ${titleText(event.title ?? '')} (id ${inlineSafe(inlineText(event.id))})`,
    `- **Event ID:** ${event.event_id}`,
    `- **Starts:** ${inlineSafe(event.start_at)}`,
  ];
  if (event.end_at) lines.push(`- **Ends:** ${inlineSafe(event.end_at)}`);
  if (event.location) lines.push(`- **Location:** ${inlineSafe(event.location)}`);
  if (event.is_ticketed !== undefined) lines.push(`- **Ticketed:** ${yesNo(event.is_ticketed)}`);
  if (event.is_member_exclusive !== undefined)
    lines.push(`- **Members only:** ${yesNo(event.is_member_exclusive)}`);
  if (event.is_free !== undefined) lines.push(`- **Free:** ${yesNo(event.is_free)}`);
  if (event.is_registration_required !== undefined)
    lines.push(`- **Registration required:** ${yesNo(event.is_registration_required)}`);
  if (event.button_url) lines.push(`- **Booking:** ${printableUrl(event.button_url)}`);
  if (event.button_caption) lines.push('', '### Booking note', quoteBlock(event.button_caption));
  if (event.description) lines.push('', '### Description', quoteBlock(event.description));
  return lines;
}

function hoursLine(entry: z.infer<typeof day>) {
  const weekday = entry.weekday.charAt(0).toUpperCase() + entry.weekday.slice(1);
  const parts = [
    `- **${inlineSafe(inlineText(weekday))}**`,
    entry.is_closed === undefined ? 'unknown' : entry.is_closed ? 'closed' : 'open',
  ];
  for (const [label, start, end] of [
    ['public', entry.public_open, entry.public_close],
    ['member hours', entry.member_open, entry.member_close],
  ] as const) {
    if (start || end)
      parts.push(
        `${label} ${start ? inlineSafe(start) : 'unknown'}–${end ? inlineSafe(end) : 'unknown'}`,
      );
  }
  return parts.join(' · ');
}

/** Upcoming occurrences plus hours, or only hours with limit zero. */
export const findEvents = tool('artic_find_events', {
  title: 'Find events and opening hours',
  description:
    'Find public Art Institute of Chicago events from today onward and check current museum hours. Searches individual start dates, soonest first. Repeated events count once per occurrence. For a family visit try query family. Check booking notes alongside event flags, which can disagree. Set limit to 0 for hours alone. For exhibition runs use artic_search_exhibitions. Retain copyright notices and cite the Art Institute of Chicago for noncommercial educational and personal use.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    query: blankAsUnset(z.string().trim().max(200).optional()).describe(
      'Event text, such as family or lecture. All terms must match by default. With other terms, ignores common words such as the and of and punctuation standing alone such as & outside quotes. Needs a word or number; * alone matches every event in the date range.',
    ),
    date_from: calendarDate.describe(
      'First start date in Chicago, YYYY-MM-DD, inclusive. Omitted and earlier dates both mean today.',
    ),
    date_to: calendarDate.describe(
      'Last start date in Chicago, YYYY-MM-DD, inclusive. Omit for all later published dates.',
    ),
    page: numberInput(z.int().min(1).max(SEARCH_WINDOW).default(1)).describe(
      'Page of occurrences, starting at 1. A page must start within the first 1,000 matches. A page crossing match 1,000 ends there.',
    ),
    limit: limitInput(10, 0).describe(
      `Requested occurrences per page, at most ${PAGE_MAX}. Set to 0 for current hours alone without an event search or count.`,
    ),
  }),
  output: z.object({
    occurrences: z
      .array(occurrence.describe('One public occurrence with any recorded booking conditions.'))
      .optional()
      .describe(
        'Individual start dates ordered by start time, then occurrence ID. Absent for hours alone.',
      ),
    page: z.number().optional().describe('Page returned, starting at 1. Absent for hours alone.'),
    has_more: z
      .boolean()
      .optional()
      .describe('Whether more occurrences follow. Absent for hours alone.'),
    next_page: z
      .number()
      .optional()
      .describe('Next page to request with the same limit and filters, when reachable.'),
    hours: z
      .object({
        weekdays: z
          .array(day.describe('Opening hours when known. Closed days carry no times.'))
          .describe('Current Chicago schedule from Monday through Sunday.'),
        additional_text: z
          .string()
          .optional()
          .describe('Museum notes about holidays or other changes.'),
        updated_at: z.string().optional().describe('When the museum last updated its hours.'),
      })
      .optional()
      .describe('Current museum hours, absent if unavailable. Later dates may differ.'),
    license_text: z
      .string()
      .describe('Museum license text, verbatim. Retain notices and cite the source.'),
    source_citation: z.string().describe('Source citation to keep with this material.'),
  }),
  enrichment: {
    totalCount: z
      .number()
      .optional()
      .describe('Matching occurrences before paging. Absent for hours alone.'),
    truncated: z.boolean().optional().describe('Whether more occurrences follow this page.'),
    shown: z.number().optional().describe('Occurrences on this page.'),
    cap: z.number().optional().describe('Applied occurrence limit.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Current schedule caveats, unavailable fields, empty searches and paging guidance.',
      ),
  },
  errors: [
    {
      reason: 'query_without_terms',
      code: JsonRpcErrorCode.ValidationError,
      when: 'query holds no word, number or searchable symbol and is not exactly *.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Use a word or number such as family in query, or omit query to list every event in the date range.',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The supplied date_from is later than date_to.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Set date_from on or before date_to, both as YYYY-MM-DD, and call artic_find_events again.',
    },
    {
      reason: 'page_beyond_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The first match on the requested page is beyond match 1,000 at the applied limit.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Narrow artic_find_events with query, date_from or date_to and start again at page 1.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The Art Institute API throttled this server and retries ran out, or the shared request queue could not start the call in time.',
      retryable: true,
      thrownBy: 'service',
      recovery: 'Wait about a minute, then retry artic_find_events one page at a time.',
    },
    {
      reason: 'request_blocked',
      code: JsonRpcErrorCode.Forbidden,
      when: "The Art Institute API's firewall blocked the request, as it does for markup or script-like text and for bursts of traffic.",
      retryable: false,
      thrownBy: 'service',
      recovery:
        'Remove markup or script-like text from query, or wait about a minute if it holds none, then call artic_find_events again.',
    },
    {
      reason: 'upstream_rejected_query',
      code: JsonRpcErrorCode.InternalError,
      when: 'The Art Institute API rejected a request this server built from valid inputs.',
      retryable: false,
      thrownBy: 'service',
      recovery:
        'Retry artic_find_events with fewer query words or without date filters. For hours alone use limit 0.',
    },
  ],
  async handler(input, ctx) {
    if (input.date_from && input.date_to && input.date_from > input.date_to) {
      throw ctx.fail(
        'invalid_date_range',
        `date_from ${input.date_from} is later than date_to ${input.date_to}.`,
      );
    }
    if (input.limit === 0) {
      const schedule = await loadHours(ctx);
      ctx.enrich.notice(HOURS_NOTICE);
      return { ...schedule, source_citation: SOURCE_CITATION };
    }
    const kind = input.query && classifyQuery(input.query);
    if (kind === 'no_terms')
      throw ctx.fail(
        'query_without_terms',
        'query has no searchable term. Try a word such as family.',
      );
    const limit = Math.min(input.limit, PAGE_MAX);
    const { firstMatch, position } = pageWindow(input.page, limit);
    if (position === 'beyond')
      throw ctx.fail(
        'page_beyond_window',
        `Page ${input.page} with applied limit ${limit} starts at match ${firstMatch}, past the first 1,000.`,
      );
    const result = await loadEventRecords(
      { ...input, limit, query: kind === 'terms' ? input.query : undefined },
      ctx,
    );
    const { occurrences, total, hours, today } = result;
    const paging = pageInfo(total, input.page, limit);
    const shown = occurrences.length;
    const notices = clampNotice(ctx, findEvents.name, input.limit, limit);
    if (kind === 'match_all') notices.push('query * applies no text condition.');
    if (input.date_to && input.date_to < today) {
      notices.push(`This range is in the past. The calendar starts today (${today} in Chicago).`);
    } else {
      if (input.date_from && input.date_from < today)
        notices.push(`The calendar starts today (${today} in Chicago).`);
      if (total === 0)
        notices.push(
          kind === 'terms'
            ? 'No occurrences matched. Try fewer words or widen the dates.'
            : 'No public occurrences are published for these dates. Try a wider range or check again later.',
        );
      else if (!shown)
        notices.push(
          `Page ${input.page} is past the last match (${total} total). Request a lower page.`,
        );
      else if (paging.next_page !== undefined)
        notices.push(`More matches: call again with page ${paging.next_page}.`);
      else notices.push(...windowNotices(total, input.page, limit));
    }
    notices.push(...result.notices);
    if (hours) notices.push(HOURS_NOTICE);
    ctx.enrich.total(total);
    ctx.enrich({ shown, cap: limit, truncated: paging.has_more });
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return {
      occurrences,
      page: input.page,
      has_more: paging.has_more,
      ...(paging.next_page !== undefined ? { next_page: paging.next_page } : {}),
      ...(hours ? { hours } : {}),
      license_text: result.license_text,
      source_citation: SOURCE_CITATION,
    };
  },

  format: (result) => {
    const lines: string[] = [];
    if (result.occurrences) lines.push(`# Events (${result.occurrences.length} on this page)`);
    if (result.page !== undefined) lines.push(`**Page:** ${result.page}`);
    if (result.has_more !== undefined) lines.push(`**More matches:** ${yesNo(result.has_more)}`);
    if (result.next_page !== undefined) lines.push(`**Next page:** ${result.next_page}`);
    for (const event of result.occurrences ?? []) lines.push(...occurrenceLines(event));
    if (result.hours) {
      lines.push('', '## Current hours in Chicago', ...result.hours.weekdays.map(hoursLine));
      if (result.hours.updated_at)
        lines.push(`- **Updated:** ${inlineSafe(result.hours.updated_at)}`);
      if (result.hours.additional_text) lines.push('', quoteBlock(result.hours.additional_text));
    }
    lines.push(
      '',
      '## License',
      quoteBlock(result.license_text),
      '',
      `**Source citation:** ${result.source_citation}`,
    );
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
