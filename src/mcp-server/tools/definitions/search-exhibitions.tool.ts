/**
 * @fileoverview `artic_search_exhibitions` — searches past, current, and
 * upcoming exhibitions by text, recorded artwork/artist relationships, and an
 * overlapping date window, with the artworks shown and linked scanned
 * catalogues when the museum lists them.
 * @module mcp-server/tools/definitions/search-exhibitions.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { markdownImage } from '@cyanheads/mcp-ts-core/utils';
import { getAicService } from '@/services/aic/aic-service.js';
import {
  blankAsUnset,
  booleanInput,
  calendarDate,
  classifyQuery,
  inlineSafe,
  numberInput,
  PAGE_MAX,
  pageInfo,
  pageWindow,
  printableUrl,
  quoteBlock,
  windowNotices,
} from '@/services/aic/aic-text.js';
import { attachExhibitionDocuments } from '@/services/aic/exhibition-records.js';
import { titleText, yesNo } from '../artwork-output.js';
import { clampNotice, limitInput } from '../result-limit.js';

const WHEN = ['any', 'current', 'upcoming', 'past'] as const;
const SORTS = ['relevance', 'start_desc', 'start_asc'] as const;

const MATCH_ALL_NOTICE = 'query * matched every exhibition; only the other filters applied.';

const ExhibitionSchema = z
  .object({
    id: z.number().describe('Exhibition id. No tool fetches an exhibition by id.'),
    title: z.string().describe('Exhibition title; empty when the museum lists none.'),
    status: z
      .string()
      .optional()
      .describe(
        'Museum status label (Closed, Confirmed, Traveling). It does not say whether the show is on now; the when filter does.',
      ),
    start: z
      .string()
      .optional()
      .describe(
        'Opening date and time, ISO 8601 with offset; absent when not recorded. A show without one is never current or upcoming, and date windows match it on its closing date alone.',
      ),
    end: z
      .string()
      .optional()
      .describe(
        'Closing date and time, ISO 8601 with offset; absent when not recorded. A show without one counts as closed after its opening date when marked Closed, else as still running from its opening.',
      ),
    gallery: z.string().optional().describe('Gallery where the exhibition is held.'),
    summary: z.string().optional().describe('Short description the museum wrote.'),
    web_url: z.string().optional().describe('Exhibition page on artic.edu.'),
    image_url: z
      .string()
      .optional()
      .describe(
        "Exhibition image: an 843 px IIIF URL when the museum links an image id, else the museum's own image URL.",
      ),
    is_featured: z
      .boolean()
      .optional()
      .describe('True when the museum features the exhibition; absent when not recorded.'),
    artwork_count: z.number().describe('Artworks the museum lists for the show; 0 when none.'),
    artworks: z
      .array(
        z
          .object({
            id: z.number().describe('Artwork id; pass to artic_get_artworks.'),
            title: z
              .string()
              .optional()
              .describe(
                'Artwork title, only when include_artwork_titles is true and the museum supplies a matching title.',
              ),
          })
          .describe('One artwork shown.'),
      )
      .describe('Artworks shown, when the museum lists them; pass ids to artic_get_artworks.'),
    artist_ids: z
      .array(z.number())
      .describe(
        'Ids of artists in the show; pass as ids to artic_search_artists or one as artist_id to artic_search_artworks.',
      ),
    documents: z
      .array(
        z
          .object({
            id: z.string().describe('Text asset id (uuid).'),
            title: z
              .string()
              .describe(
                'Document title, often a file name such as AIC1970OKeeffe_comb.pdf; empty when the museum lists none.',
              ),
            url: z.string().describe('Document URL on artic.edu.'),
          })
          .describe('One scanned exhibition catalogue or checklist.'),
      )
      .optional()
      .describe(
        'Scanned exhibition catalogues and checklists linked to the show, in museum order; absent when none are linked or when they could not be loaded, never an empty list. Titles are often file names. Metadata here is CC0, but the linked files themselves can carry rights beyond CC0.',
      ),
  })
  .describe('One matching exhibition.');

type Exhibition = z.infer<typeof ExhibitionSchema>;

function exhibitionLines(exhibition: Exhibition): string[] {
  const lines = [`## ${titleText(exhibition.title)} (id ${exhibition.id})`];
  const dates =
    exhibition.start || exhibition.end
      ? [
          exhibition.start ? `opens ${inlineSafe(exhibition.start)}` : 'opening date not recorded',
          exhibition.end ? `closes ${inlineSafe(exhibition.end)}` : 'closing date not recorded',
        ].join(' · ')
      : 'not recorded';
  lines.push(`- **Dates:** ${dates}`);
  const facts: string[] = [];
  if (exhibition.status) facts.push(`**Status:** ${inlineSafe(exhibition.status)}`);
  if (exhibition.gallery) facts.push(`**Gallery:** ${inlineSafe(exhibition.gallery)}`);
  if (exhibition.is_featured !== undefined) {
    facts.push(`**Featured:** ${yesNo(exhibition.is_featured)}`);
  }
  if (facts.length > 0) lines.push(`- ${facts.join(' · ')}`);
  if (exhibition.web_url) lines.push(`- **Web:** ${printableUrl(exhibition.web_url)}`);
  if (exhibition.image_url)
    lines.push(`- **Image:** ${markdownImage(exhibition.image_url, exhibition.image_url)}`);
  if (exhibition.artist_ids.length > 0) {
    lines.push(`- **Artist ids:** ${exhibition.artist_ids.join(', ')}`);
  }
  lines.push(`- **Artworks listed:** ${exhibition.artwork_count}`);
  for (const artwork of exhibition.artworks) {
    lines.push(
      artwork.title === undefined
        ? `  - id ${artwork.id}`
        : `  - ${titleText(artwork.title)} (id ${artwork.id})`,
    );
  }
  if (exhibition.summary) lines.push('', '### Summary', quoteBlock(exhibition.summary));
  if (exhibition.documents && exhibition.documents.length > 0) {
    lines.push('', '### Documents');
    for (const doc of exhibition.documents) {
      lines.push(`- ${titleText(doc.title)} · ${printableUrl(doc.url)} · id ${inlineSafe(doc.id)}`);
    }
  }
  return lines;
}

export const searchExhibitions = tool('artic_search_exhibitions', {
  title: 'Search exhibitions',
  description:
    'Search Art Institute of Chicago exhibitions by text, date, artwork_id, or artist_id. Relationship filters cover recorded museum links. An absent link does not prove an artwork or artist never appeared in a show. For the full exhibition record of one artwork, read the exhibition_history section of artic_get_artworks. Results carry dates, gallery, summary, web page, listed artwork ids, and linked scanned catalogues or checklists in documents when the museum provides them (titles are often file names, and linked files can carry rights beyond CC0). Set include_artwork_titles to true for titles. Pass artwork ids to artic_get_artworks for full records.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    artwork_id: numberInput(z.number().int().positive().optional()).describe(
      'Exact museum artwork id, from artic_search_artworks or artic_get_artworks; matches recorded exhibition relationships. Combined with every other condition using AND.',
    ),
    artist_id: numberInput(z.number().int().positive().optional()).describe(
      'Exact museum agent id, from artic_search_artists or an artwork artist_id; matches recorded exhibition relationships. Combined with every other condition using AND.',
    ),
    query: blankAsUnset(z.string().trim().max(200).optional()).describe(
      'Text matched against exhibition titles, descriptions, and other fields; all terms must match by default. With other terms, ignores common words such as the and of (even after +) and punctuation standing alone such as & outside quotes. Needs a word or number; * alone matches every exhibition.',
    ),
    when: blankAsUnset(z.enum(WHEN).default('any')).describe(
      'current: open today; upcoming: opens after today; past: closed before today; any: no date condition. A show with no recorded closing date is past when marked Closed, else current from its opening.',
    ),
    date_from: calendarDate.describe(
      'Earliest date, YYYY-MM-DD; an exhibition matches when its run overlaps date_from to date_to. A show with no recorded closing date ran on its opening date alone when marked Closed, else runs on from its opening; one with only a closing date ran on that date alone; one with no dates matches no window.',
    ),
    date_to: calendarDate.describe(
      'Latest date, YYYY-MM-DD; an exhibition matches when its run overlaps date_from to date_to. Missing dates are read as described for date_from.',
    ),
    sort: blankAsUnset(z.enum(SORTS).optional()).describe(
      'relevance ranks by query text; start_desc and start_asc sort by opening date. Defaults to relevance with a query, else start_desc; relevance without a query sorts as start_desc.',
    ),
    include_artwork_titles: booleanInput(z.boolean().default(false)).describe(
      'Include titles alongside listed artwork ids when the museum supplies matching titles. The default returns ids alone in museum order.',
    ),
    page: numberInput(z.number().int().min(1).max(1000).default(1)).describe(
      'Page to return (1-based). A page must start within the first 1,000 matches; one that crosses match 1,000 holds only the rows up to it.',
    ),
    limit: limitInput(10).describe(
      `Requested exhibitions per page. At most ${PAGE_MAX} are returned.`,
    ),
  }),
  output: z.object({
    exhibitions: z
      .array(ExhibitionSchema)
      .describe('Matching exhibitions on this page, in ranked or sorted order.'),
    when_applied: z.enum(WHEN).describe('The when condition applied.'),
    sort_applied: z.enum(SORTS).describe('Order applied.'),
    page: z.number().describe('Page returned (1-based).'),
    has_more: z.boolean().describe('True when more matches exist beyond this page.'),
    next_page: z
      .number()
      .optional()
      .describe(
        'Page to request next; absent when nothing remains or the next page would start past match 1,000.',
      ),
    license_text: z.string().describe('License statement from the API for this data, verbatim.'),
  }),
  enrichment: {
    totalCount: z.number().describe('Matches for the query and filters, before paging.'),
    truncated: z.boolean().describe('True when more matches exist beyond this page.'),
    shown: z.number().describe('Exhibitions returned on this page.'),
    cap: z.number().describe('The limit applied to this page.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when nothing matched, more pages exist, the page was shortened at match 1,000, the reachable window is exhausted, or linked scanned catalogues were capped or could not be loaded.',
      ),
  },
  errors: [
    {
      reason: 'query_without_terms',
      code: JsonRpcErrorCode.ValidationError,
      when: 'query holds only punctuation, currency or math signs, or search operators, with no letter, number, or symbol such as © or ★, and is not exactly *.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Put a word or number in query, or omit query to list exhibitions by when, date_from, date_to, artwork_id, or artist_id alone.',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'date_from is later than date_to.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Set date_from on or before date_to, both as YYYY-MM-DD, and call artic_search_exhibitions again.',
    },
    {
      reason: 'page_beyond_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The page starts past match 1,000, the last reachable one: (page - 1) times the applied limit is 1,000 or more.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Only the first 1,000 matches are reachable. Narrow artic_search_exhibitions with artwork_id, artist_id, query text, when, or date_from and date_to, and start again at page 1.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The Art Institute API throttled this server and retries ran out, or the shared request queue could not start the call in time.',
      retryable: true,
      recovery:
        'Wait about a minute, then retry artic_search_exhibitions. Space out page requests and reuse results.',
      thrownBy: 'service',
    },
    {
      reason: 'request_blocked',
      code: JsonRpcErrorCode.Forbidden,
      when: "The Art Institute API's firewall blocked the request, as it does for markup or script-like text and for bursts of traffic.",
      retryable: false,
      recovery:
        'Remove markup or script-like text, such as HTML tags, from query, then call artic_search_exhibitions again; if it holds none, wait about a minute first.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected_query',
      code: JsonRpcErrorCode.InternalError,
      when: 'The Art Institute API rejected a request this server built from valid inputs.',
      retryable: false,
      recovery:
        'Retry artic_search_exhibitions with fewer query words and without date_from, date_to, artwork_id, and artist_id; the server built a query the API rejected.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const requestedLimit = input.limit;
    input = { ...input, limit: Math.min(input.limit, PAGE_MAX) };
    ctx.enrich.total(0);
    ctx.enrich({ truncated: false, shown: 0, cap: input.limit });

    const queryKind = input.query === undefined ? undefined : classifyQuery(input.query);
    if (queryKind === 'no_terms') {
      throw ctx.fail(
        'query_without_terms',
        'query holds no word or number to search for; try words such as "impressionism".',
      );
    }
    const { firstMatch, position } = pageWindow(input.page, input.limit);
    if (position === 'beyond') {
      throw ctx.fail(
        'page_beyond_window',
        `Page ${input.page} with applied limit ${input.limit} starts at match ${firstMatch}, past the first 1,000.`,
      );
    }

    if (input.date_from && input.date_to && input.date_from > input.date_to) {
      throw ctx.fail(
        'invalid_date_range',
        `date_from ${input.date_from} is later than date_to ${input.date_to}.`,
      );
    }

    // `*` matches every exhibition, so it searches like an omitted query: no text condition, newest first.
    const textQuery = queryKind === 'match_all' ? undefined : input.query;
    const result = await getAicService().searchExhibitions(
      {
        artwork_id: input.artwork_id,
        artist_id: input.artist_id,
        query: textQuery,
        when: input.when,
        date_from: input.date_from,
        date_to: input.date_to,
        include_artwork_titles: input.include_artwork_titles,
        sort: input.sort ?? (textQuery ? 'relevance' : 'start_desc'),
        page: input.page,
        limit: input.limit,
      },
      ctx,
    );
    const { exhibitions, notices: documentNotices } = await attachExhibitionDocuments(
      result.exhibitions,
      result.document_ids,
      ctx,
    );
    const paging = pageInfo(result.total, input.page, input.limit);
    const shown = exhibitions.length;
    ctx.enrich.total(result.total);
    ctx.enrich({ shown });

    const fragments = clampNotice(ctx, searchExhibitions.name, requestedLimit, input.limit);
    if (queryKind === 'match_all') fragments.push(MATCH_ALL_NOTICE);
    if (result.total === 0) {
      fragments.push('No exhibitions matched.');
      const relationships: string[] = [];
      if (input.artwork_id !== undefined) relationships.push(`artwork_id ${input.artwork_id}`);
      if (input.artist_id !== undefined) relationships.push(`artist_id ${input.artist_id}`);
      if (relationships.length > 0) {
        fragments.push(
          `Applied ${relationships.join(' and ')} to recorded relationships. Remove artwork_id or artist_id to widen the search; absent museum links do not prove an artwork or artist never appeared in an exhibition.`,
        );
      }
      if (input.when !== 'any') fragments.push('Set when to "any" to include all dates.');
      if (input.date_from || input.date_to) fragments.push('Widen date_from/date_to.');
      if (queryKind === 'terms') fragments.push('All words must match; try fewer words.');
    } else if (shown === 0) {
      fragments.push(
        `Page ${input.page} is past the last match (${result.total} total); request a lower page.`,
      );
    } else if (paging.next_page !== undefined) {
      fragments.push(`More matches: call again with page ${paging.next_page}.`);
    } else {
      fragments.push(...windowNotices(result.total, input.page, input.limit));
    }
    fragments.push(...documentNotices);
    const notice = fragments.join(' ');
    if (paging.has_more) ctx.enrich.truncated({ shown, cap: input.limit, guidance: notice });
    else if (notice) ctx.enrich.notice(notice);

    return {
      exhibitions,
      when_applied: input.when,
      sort_applied: result.sort_applied,
      page: input.page,
      has_more: paging.has_more,
      ...(paging.next_page !== undefined ? { next_page: paging.next_page } : {}),
      license_text: result.license_text,
    };
  },

  format: (result) => {
    const paging = [
      `**Page:** ${result.page}`,
      `**When applied:** ${result.when_applied}`,
      `**Sort applied:** ${result.sort_applied}`,
      `**More matches:** ${yesNo(result.has_more)}`,
    ];
    if (result.next_page !== undefined) paging.push(`**Next page:** ${result.next_page}`);
    const lines = [`# Exhibitions (${result.exhibitions.length} on this page)`, paging.join(' · ')];
    if (result.exhibitions.length === 0) lines.push('', 'No exhibition rows on this page.');
    for (const exhibition of result.exhibitions) lines.push('', ...exhibitionLines(exhibition));
    lines.push('', '## License', quoteBlock(result.license_text));
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
