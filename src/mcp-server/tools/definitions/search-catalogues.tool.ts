/**
 * @fileoverview Search online scholarly catalogue sections by text and recorded links.
 * @module mcp-server/tools/definitions/search-catalogues.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  blankAsUnset,
  classifyQuery,
  numberInput,
  PAGE_MAX,
  pageInfo,
  pageWindow,
  SEARCH_WINDOW,
  windowNotices,
} from '@/services/aic/aic-text.js';
import { searchSections } from '@/services/aic/catalogue-sections.js';
import { yesNo } from '../artwork-output.js';
import { catalogueTerms, sectionLines, sectionSchema, termsLines } from '../catalogue-output.js';
import { clampNotice, limitInput } from '../result-limit.js';

/** List section metadata without requesting catalogue bodies. */
export const searchCatalogues = tool('artic_search_catalogues', {
  title: 'Search scholarly catalogues',
  description:
    "Search the Art Institute of Chicago's scholarly catalogues, including essays without linked artworks. Supply at least one of query, artwork_id or publication_id. All supplied conditions must match. Pass a section id to artic_read_catalogue_section for the text. Catalogue material carries noncommercial educational and personal use terms. Retain notices and cite the author and source.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    query: blankAsUnset(z.string().trim().max(200).optional()).describe(
      'Search section titles and text. All terms must match by default. Use double quotes for a phrase. With other terms, ignores common words such as the and of and punctuation standing alone such as & outside quotes. Needs a word or number; * alone matches every section within the id filters.',
    ),
    artwork_id: numberInput(z.int().positive().optional()).describe(
      'Limit to sections linked to this exact artwork id from artic_search_artworks.',
    ),
    publication_id: numberInput(z.int().positive().optional()).describe(
      'Limit to this exact publication id from a previous catalogue search.',
    ),
    page: numberInput(z.int().min(1).max(SEARCH_WINDOW).default(1)).describe(
      'Page to return (1-based). A page must start within the first 1,000 matches; one that crosses match 1,000 holds only the rows up to it.',
    ),
    limit: limitInput(10).describe(
      `Requested sections per page. At most ${PAGE_MAX} are returned, stopping at match 1,000.`,
    ),
  }),
  output: z.object({
    sections: z
      .array(sectionSchema)
      .describe('Matching sections on this page, without their text.'),
    page: z.number().describe('Page returned, starting at 1.'),
    has_more: z.boolean().describe('True when more sections match beyond this page.'),
    next_page: z
      .number()
      .optional()
      .describe(
        'Page to request next; absent when nothing remains or the next page would start past match 1,000.',
      ),
    ...catalogueTerms,
  }),
  enrichment: {
    totalCount: z.number().describe('Matching sections before paging.'),
    truncated: z.boolean().describe('True when more sections match beyond this page.'),
    shown: z.number().describe('Sections returned on this page.'),
    cap: z.number().describe('Applied page size.'),
    notice: z.string().optional().describe('Guidance on empty results, limits and continuation.'),
  },
  errors: [
    {
      reason: 'missing_criteria',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No search condition was supplied.',
      retryable: false,
      severity: 'notice',
      recovery: 'Supply query, artwork_id or publication_id. Use query * to browse sections.',
    },
    {
      reason: 'query_without_terms',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The query contains only punctuation or operators other than * alone.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Put a word or number in query, or omit query to search by artwork_id or publication_id alone.',
    },
    {
      reason: 'page_beyond_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The page starts past match 1,000, the last reachable one: (page - 1) times the applied limit is 1,000 or more.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Only the first 1,000 matches are reachable. Narrow artic_search_catalogues with query, artwork_id or publication_id and start again at page 1.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The museum throttled this server or its request queue filled.',
      retryable: true,
      recovery: 'Wait about a minute, then retry artic_search_catalogues one page at a time.',
      thrownBy: 'service',
    },
    {
      reason: 'request_blocked',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The museum firewall blocked this request.',
      retryable: false,
      recovery:
        'Remove any markup from query before calling artic_search_catalogues again. For plain text, wait about a minute first.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected_query',
      code: JsonRpcErrorCode.InternalError,
      when: 'The museum rejected a search built from valid inputs.',
      retryable: false,
      recovery: 'Retry artic_search_catalogues with fewer words or a single id filter.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    if (!input.query && input.artwork_id === undefined && input.publication_id === undefined) {
      throw ctx.fail('missing_criteria', 'Catalogue search needs at least one condition.');
    }
    const queryKind = input.query && classifyQuery(input.query);
    if (queryKind === 'no_terms') {
      throw ctx.fail('query_without_terms', 'The catalogue query contains no searchable terms.');
    }
    const { page } = input;
    const limit = Math.min(input.limit, PAGE_MAX);
    const { firstMatch, position } = pageWindow(page, limit);
    if (position === 'beyond') {
      throw ctx.fail(
        'page_beyond_window',
        `Page ${page} with limit ${limit} starts at match ${firstMatch}, past the first 1,000.`,
      );
    }

    const { total, sections, license_text, source_citation } = await searchSections(
      { ...input, limit },
      ctx,
    );
    const paging = pageInfo(total, page, limit);
    const shown = sections.length;
    const notices = clampNotice(ctx, searchCatalogues.name, input.limit, limit);
    if (queryKind === 'match_all')
      notices.push('query * applies no text condition. Any id filters still apply.');
    if (!total) {
      notices.push(
        'No catalogue sections matched. Check the ids or try fewer terms. Some sections have no linked artwork.',
      );
    } else if (!shown) {
      notices.push(`Page ${page} is past the last match (${total} total); request a lower page.`);
    } else if (paging.next_page !== undefined) {
      notices.push(`More matches: call again with page ${paging.next_page}.`);
    } else {
      notices.push(...windowNotices(total, page, limit));
    }
    ctx.enrich.total(total);
    ctx.enrich({ truncated: paging.has_more, shown, cap: limit });
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return {
      sections,
      page,
      has_more: paging.has_more,
      ...(paging.next_page !== undefined ? { next_page: paging.next_page } : {}),
      license_text,
      source_citation,
    };
  },

  format: (result) => {
    const paging = [`**Page:** ${result.page}`, `**More matches:** ${yesNo(result.has_more)}`];
    if (result.next_page !== undefined) paging.push(`**Next page:** ${result.next_page}`);
    const lines = [
      `# Catalogue sections (${result.sections.length} on this page)`,
      paging.join(' · '),
    ];
    if (!result.sections.length) lines.push('', 'No sections on this page.');
    for (const section of result.sections) lines.push('', ...sectionLines(section));
    lines.push(...termsLines(result.license_text, result.source_citation));
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
