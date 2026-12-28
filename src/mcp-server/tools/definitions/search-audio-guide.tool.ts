/**
 * @fileoverview `artic_search_audio_guide` — text search over the museum's
 * mobile audio-guide stops: title, MP3 URL, and transcript. The content is
 * licensed for noncommercial educational use, so every response carries the
 * upstream license text and a source citation.
 * @module mcp-server/tools/definitions/search-audio-guide.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getAicService } from '@/services/aic/aic-service.js';
import {
  classifyQuery,
  numberInput,
  PAGE_MAX,
  pageInfo,
  pageWindow,
  printableUrl,
  quoteBlock,
  windowNotices,
} from '@/services/aic/aic-text.js';
import { titleText, yesNo } from '../artwork-output.js';
import { clampNotice, limitInput } from '../result-limit.js';

const SOURCE_CITATION =
  'Audio guide content © Art Institute of Chicago and third parties, https://www.artic.edu/terms';

const MATCH_ALL_NOTICE = 'query * matched every audio-guide stop; no text condition applied.';

export const searchAudioGuide = tool('artic_search_audio_guide', {
  title: 'Search audio guide',
  description:
    "Search the Art Institute of Chicago's mobile audio-guide stops by text, matching stop titles and transcripts. Returns each stop's title, MP3 URL, and transcript text. Stops carry no artwork id, so match a stop to a work by its title. Omit a trailing tour name such as (The Essentials Tour) when searching artworks, keeping parentheses that belong to the work. For a known artwork, artic_get_artworks related_media lists the recordings linked to it. Some stops are in Spanish, and titles are sometimes internal file names. This content is for noncommercial educational and personal use only: keep the copyright notice and cite the Art Institute of Chicago.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe(
        "Text matched against stop titles and transcripts; all terms must match by default. With other terms, ignores common words such as the and of (even after +) and punctuation standing alone such as & outside quotes. An artwork's title or the artist's surname works well. Needs a word or number; * alone matches every stop.",
      ),
    page: numberInput(z.number().int().min(1).max(1000).default(1)).describe(
      'Page to return (1-based). A page must start within the first 1,000 matches; one that crosses match 1,000 holds only the rows up to it.',
    ),
    limit: limitInput(2).describe(
      `Requested stops per page. At most ${PAGE_MAX} are returned, each with its whole transcript.`,
    ),
  }),
  output: z.object({
    stops: z
      .array(
        z
          .object({
            id: z
              .number()
              .describe(
                'Audio-guide stop id; no tool fetches a stop by id, so each row carries the full stop.',
              ),
            title: z
              .string()
              .describe(
                'Stop title, sometimes a file name or empty. Omit a parenthesized tour name when searching artworks.',
              ),
            audio_url: z
              .string()
              .optional()
              .describe(
                'MP3 URL of the recording, already percent-encoded; absent when none is recorded.',
              ),
            transcript: z
              .string()
              .optional()
              .describe(
                'Transcript of the recording, sometimes in Spanish; absent when the museum has none.',
              ),
          })
          .describe('One matching audio-guide stop.'),
      )
      .describe('Matching stops on this page, in relevance order.'),
    page: z.number().describe('Page returned (1-based).'),
    has_more: z.boolean().describe('True when more matches exist beyond this page.'),
    next_page: z
      .number()
      .optional()
      .describe(
        'Page to request next; absent when nothing remains or the next page would start past match 1,000.',
      ),
    license_text: z
      .string()
      .describe(
        'License statement from the API, verbatim: noncommercial educational and personal use, with notices retained and the source cited.',
      ),
    source_citation: z.string().describe('Citation to keep with any use of this content.'),
  }),
  enrichment: {
    totalCount: z.number().describe('Matches for the query, before paging.'),
    truncated: z.boolean().describe('True when more matches exist beyond this page.'),
    shown: z.number().describe('Stops returned on this page.'),
    cap: z.number().describe('The limit applied to this page.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when nothing matched, more pages exist, the page was shortened at match 1,000, or the reachable window is exhausted.',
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
        'Put a word or number in query, or send query * alone to page through the audio-guide stops.',
    },
    {
      reason: 'page_beyond_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The page starts past match 1,000, the last reachable one: (page - 1) times the applied limit is 1,000 or more.',
      retryable: false,
      severity: 'notice',
      recovery:
        "Only the first 1,000 matches are reachable. Add words to the artic_search_audio_guide query, such as the artwork title or the artist's surname, and start again at page 1.",
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The Art Institute API throttled this server and retries ran out, or the shared request queue could not start the call in time.',
      retryable: true,
      recovery:
        'Wait about a minute, then retry artic_search_audio_guide. Request one page at a time and reuse transcripts you already have.',
      thrownBy: 'service',
    },
    {
      reason: 'request_blocked',
      code: JsonRpcErrorCode.Forbidden,
      when: "The Art Institute API's firewall blocked the request, as it does for markup or script-like text and for bursts of traffic.",
      retryable: false,
      recovery:
        'Remove markup or script-like text, such as HTML tags, from query, then call artic_search_audio_guide again; if it holds none, wait about a minute first.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected_query',
      code: JsonRpcErrorCode.InternalError,
      when: 'The Art Institute API rejected a request this server built from valid inputs.',
      retryable: false,
      recovery:
        'Retry artic_search_audio_guide with fewer query words, such as the artwork title alone; the server built a query the API rejected.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const requestedLimit = input.limit;
    input = { ...input, limit: Math.min(input.limit, PAGE_MAX) };
    ctx.enrich.total(0);
    ctx.enrich({ truncated: false, shown: 0, cap: input.limit });

    const queryKind = classifyQuery(input.query);
    if (queryKind === 'no_terms') {
      throw ctx.fail(
        'query_without_terms',
        'query holds no word or number to search for; try an artwork title such as "Nighthawks".',
      );
    }
    const { firstMatch, position } = pageWindow(input.page, input.limit);
    if (position === 'beyond') {
      throw ctx.fail(
        'page_beyond_window',
        `Page ${input.page} with limit ${input.limit} starts at match ${firstMatch}, past the first 1,000.`,
      );
    }

    const result = await getAicService().searchMobileSounds(
      { query: input.query, page: input.page, limit: input.limit },
      ctx,
    );
    const paging = pageInfo(result.total, input.page, input.limit);
    const shown = result.stops.length;
    ctx.enrich.total(result.total);
    ctx.enrich({ shown });

    const fragments = clampNotice(ctx, searchAudioGuide.name, requestedLimit, input.limit);
    if (queryKind === 'match_all') fragments.push(MATCH_ALL_NOTICE);
    if (result.total === 0) {
      fragments.push(
        queryKind === 'match_all'
          ? 'No audio-guide stops matched.'
          : "No audio-guide stops matched. Try the artwork's title or the artist's surname; for a known work, artic_get_artworks lists related_media.",
      );
    } else if (shown === 0) {
      fragments.push(
        `Page ${input.page} is past the last match (${result.total} total); request a lower page.`,
      );
    } else if (paging.next_page !== undefined) {
      fragments.push(`More matches: call again with page ${paging.next_page}.`);
    } else {
      fragments.push(...windowNotices(result.total, input.page, input.limit));
    }
    const notice = fragments.join(' ');
    if (paging.has_more) ctx.enrich.truncated({ shown, cap: input.limit, guidance: notice });
    else if (notice) ctx.enrich.notice(notice);

    return {
      stops: result.stops,
      page: input.page,
      has_more: paging.has_more,
      ...(paging.next_page !== undefined ? { next_page: paging.next_page } : {}),
      license_text: result.license_text,
      source_citation: SOURCE_CITATION,
    };
  },

  format: (result) => {
    const paging = [`**Page:** ${result.page}`, `**More matches:** ${yesNo(result.has_more)}`];
    if (result.next_page !== undefined) paging.push(`**Next page:** ${result.next_page}`);
    const lines = [`# Audio-guide stops (${result.stops.length} on this page)`, paging.join(' · ')];
    if (result.stops.length === 0) lines.push('', 'No stops on this page.');
    for (const stop of result.stops) {
      lines.push('', `## ${titleText(stop.title)} (id ${stop.id})`);
      lines.push(
        `- **Audio:** ${stop.audio_url ? printableUrl(stop.audio_url) : 'no recording URL'}`,
      );
      if (stop.transcript) lines.push('', '### Transcript', quoteBlock(stop.transcript));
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
