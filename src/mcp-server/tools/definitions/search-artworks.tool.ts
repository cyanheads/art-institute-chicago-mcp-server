/**
 * @fileoverview `artic_search_artworks` — collection search by text and
 * structured filters, with optional facet counts over the filtered set and
 * date or acquisition sorting. Rows are compact; full records come from `artic_get_artworks`.
 * @module mcp-server/tools/definitions/search-artworks.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getAicService } from '@/services/aic/aic-service.js';
import {
  blankAsUnset,
  booleanInput,
  classifyQuery,
  galleryInput,
  hasInnerArtistAnd,
  inlineSafe,
  listInput,
  numberInput,
  PAGE_MAX,
  pageInfo,
  pageWindow,
  quoteBlock,
  SEARCH_WINDOW,
  sourceWidth,
  unsizedUrlClause,
  VOCABULARY_FILTERS,
  vocabularyInput,
  windowNotices,
  YEAR_MAX,
  YEAR_MIN,
} from '@/services/aic/aic-text.js';
import { artworkSummaryShape, summaryLines, titleText, yesNo } from '../artwork-output.js';
import { clampNotice, limitInput } from '../result-limit.js';

/** Every vocabulary filter, in field table order, then artist; each value facet passes back as its filter. */
const FACETS = [...VOCABULARY_FILTERS, 'artist'] as const;

const LEVELS = ['Web Basic', 'Web Cataloged', 'Web Everything'] as const;
const HISTORY_FIELDS = ['provenance_text', 'exhibition_text'] as const;
const historyText = blankAsUnset(z.string().trim().max(200).optional());

const SCOPE_FLAGS = ['public_domain_only', 'on_view_only', 'has_image', 'has_sound'] as const;

/** The museum's founding year; the earliest recorded acquisition fiscal year is 1890. */
const ACQUIRED_MIN = 1879;

/** `scope` says how the counts relate to the matching works, when a work can carry several values or none. */
const facetValues = (filter: string, scope = '') =>
  z
    .array(
      z
        .object({
          value: z
            .string()
            .describe(`Value as indexed; pass it back verbatim as the ${filter} filter.`),
          count: z.number().describe('Matching artworks carrying this value.'),
        })
        .describe('One facet value and its count.'),
    )
    .optional()
    .describe(`Top ${filter} values over the filtered set, most common first.${scope}`);

const OVERLAPPING = ' A work can carry several values, so counts overlap.';

const MATCH_ALL_NOTICE = 'query * matched every artwork; only the other filters applied.';

const SearchInput = z.object({
  query: blankAsUnset(z.string().trim().max(200).optional()).describe(
    'Text matched against titles, artists, descriptions, provenance, and other catalog fields; all terms must match by default. With other terms, ignores common words such as the and of (even after +) and punctuation standing alone such as & outside quotes. Supports "exact phrase", -exclude, and a | b. Needs a word or number; * alone matches every artwork.',
  ),
  artist: blankAsUnset(z.string().trim().max(120).optional()).describe(
    'Artist or culture name matched against all credits. Include a letter, number or symbol such as ★. All words must match except standalone punctuation, a leading The, A or An, and later stop words such as of and the. Other first words (Will Wilson), an inner "and" and the initial A or A. (William A. Davis) stay in the match. Within one credit, "and" also matches & between whole words. Bare "a" matches à only for a whole credit.',
  ),
  artist_id: numberInput(z.number().int().positive().optional()).describe(
    'Agent id from artic_search_artists or an artist facet row; matches preferred and other credits.',
  ),
  department: vocabularyInput(120).describe(
    'Department title as artic_lookup_vocabulary lists it (case ignored), such as Prints and Drawings.',
  ),
  artwork_type: vocabularyInput(120).describe(
    'Artwork type title as artic_lookup_vocabulary lists it (case ignored), such as Painting or Print.',
  ),
  style: vocabularyInput(120).describe(
    'Style title as artic_lookup_vocabulary lists it (case ignored), such as Impressionism; matches preferred or alternate styles.',
  ),
  subject: vocabularyInput(120).describe(
    'Subject title as artic_lookup_vocabulary lists it (case ignored).',
  ),
  classification: vocabularyInput(120).describe(
    'Classification title as artic_lookup_vocabulary lists it (case ignored), such as oil on canvas or etching.',
  ),
  material: vocabularyInput(120).describe(
    'Material title as artic_lookup_vocabulary lists it (case ignored), such as ink or gold leaf.',
  ),
  technique: vocabularyInput(120).describe(
    'Technique title as artic_lookup_vocabulary lists it (case ignored), such as black-and-white photography or plain weaving.',
  ),
  theme: vocabularyInput(120).describe(
    'Theme title as artic_lookup_vocabulary lists it (case ignored), such as Women artists.',
  ),
  place_of_origin: vocabularyInput(120).describe(
    'Place of origin as artic_lookup_vocabulary lists it (case ignored), such as france.',
  ),
  gallery: galleryInput(120).describe(
    'Gallery where the work is on view, such as Gallery 240 (a bare 240 is read as Gallery 240). Only on-view works carry a gallery.',
  ),
  year_from: numberInput(z.number().int().min(YEAR_MIN).max(YEAR_MAX).optional()).describe(
    'Earliest year; a work matches when its date span overlaps year_from to year_to. Negative for BCE.',
  ),
  year_to: numberInput(z.number().int().min(YEAR_MIN).max(YEAR_MAX).optional()).describe(
    'Latest year; a work matches when its date span overlaps year_from to year_to. Negative for BCE.',
  ),
  acquired_from: numberInput(z.number().int().min(ACQUIRED_MIN).max(YEAR_MAX).optional()).describe(
    'Earliest fiscal year in which the museum acquired the work (acquisition_fiscal_year), inclusive. Works with no recorded acquisition year never match, so this filter alone never gives a complete provenance-review set; list them with acquisition_year "unrecorded" and no acquired_from or acquired_to.',
  ),
  acquired_to: numberInput(z.number().int().min(ACQUIRED_MIN).max(YEAR_MAX).optional()).describe(
    'Latest fiscal year in which the museum acquired the work (acquisition_fiscal_year), inclusive. Works with no recorded acquisition year never match; list them with acquisition_year "unrecorded" and no acquired_from or acquired_to.',
  ),
  acquisition_year: blankAsUnset(z.enum(['recorded', 'unrecorded']).optional()).describe(
    'Filter by whether the museum records an acquisition fiscal year. Use recorded for works with a year or unrecorded for works without one. Omit acquired_from and acquired_to with unrecorded.',
  ),
  height_from: numberInput(z.number().int().positive().optional()).describe(
    'Minimum height in whole centimetres (at least 1; fractional measurements are rounded down, so 20.3 cm is indexed as 20). Diameter counts when height is absent. A work can hold several measurements (unframed, framed, sheet) and matches when any one is in range; height and width can come from different measurements (check dimensions on the row).',
  ),
  height_to: numberInput(z.number().int().positive().optional()).describe(
    'Maximum height in whole centimetres (at least 1; fractional measurements are rounded down, so 20.3 cm matches 20). Diameter counts when height is absent. A work can hold several measurements (unframed, framed, sheet) and matches when any one is in range; height and width can come from different measurements (check dimensions on the row).',
  ),
  width_from: numberInput(z.number().int().positive().optional()).describe(
    'Minimum width in whole centimetres (at least 1; fractional measurements are rounded down, so 20.3 cm is indexed as 20). Diameter counts when width is absent. A work can hold several measurements (unframed, framed, sheet) and matches when any one is in range; height and width can come from different measurements (check dimensions on the row).',
  ),
  width_to: numberInput(z.number().int().positive().optional()).describe(
    'Maximum width in whole centimetres (at least 1; fractional measurements are rounded down, so 20.3 cm matches 20). Diameter counts when width is absent. A work can hold several measurements (unframed, framed, sheet) and matches when any one is in range; height and width can come from different measurements (check dimensions on the row).',
  ),
  provenance: blankAsUnset(z.enum(['recorded', 'unrecorded']).optional()).describe(
    'recorded keeps only works whose record carries provenance text and unrecorded only those without it. Presence does not establish completeness. Web Basic records lack provenance, exhibition history, publication history and inscriptions. With acquired_from or acquired_to, works with no recorded acquisition year are still left out.',
  ),
  provenance_text: historyText.describe(
    'Match only recorded provenance text, such as "Potter Palmer". Supports phrases, -exclude and OR (|), with all words required by default. Omit provenance or use recorded.',
  ),
  exhibition_text: historyText.describe(
    'Match only recorded exhibition history, such as "Amon Carter". Supports phrases, -exclude and OR (|), with all words required by default.',
  ),
  publishing_level: blankAsUnset(
    listInput(
      z.array(z.enum(LEVELS)).min(1).max(LEVELS.length).optional(),
      LEVELS.length,
      (value) => LEVELS.find((level) => level.toLowerCase() === value.toLowerCase()) ?? value,
    ),
  ).describe(
    'Match any selected museum publishing level. Pass a single value, array or comma list. Choose Web Cataloged and Web Everything to exclude basic and unclassified records.',
  ),
  public_domain_only: booleanInput(z.boolean().default(false)).describe(
    'Only public-domain works, whose images are CC0.',
  ),
  on_view_only: booleanInput(z.boolean().default(false)).describe(
    'Only works on view at the museum now.',
  ),
  has_image: booleanInput(z.boolean().default(false)).describe(
    'Only works with an image, primary or alternate. A row carries image only for a primary image; artic_get_artworks returns alternate views as alt_images.',
  ),
  has_sound: booleanInput(z.boolean().default(false)).describe(
    'Only works the museum links to sound recordings, such as gallery audio, lectures, and podcasts; a recording can concern a related work. artic_get_artworks lists them in related_media.',
  ),
  facets: blankAsUnset(
    listInput(z.array(z.enum(FACETS)).max(FACETS.length).optional(), FACETS.length),
  ).describe(
    `Facet counts to compute over the filtered set (top 15 values each), any or all of: ${FACETS.join(', ')}. An array or a comma-separated string.`,
  ),
  sort: blankAsUnset(
    z
      .enum(['relevance', 'date_asc', 'date_desc', 'acquired_desc', 'acquired_asc'])
      .default('relevance'),
  ).describe(
    'relevance ranks by query text, or by museum popularity without it. date_asc and date_desc sort by start year: works without one come last, and records with a placeholder start year (outside -8000 to 2100) are left out. acquired_desc (recent acquisitions first) and acquired_asc sort by acquisition fiscal year, with works that have no recorded fiscal year last.',
  ),
  page: numberInput(z.number().int().min(1).max(SEARCH_WINDOW).default(1)).describe(
    'Page to return (1-based). A page must start within the first 1,000 matches; one that crosses match 1,000 holds only the rows up to it.',
  ),
  limit: limitInput(10, 0).describe(
    `Requested rows per page. At most ${PAGE_MAX} are returned. 0 returns only totalCount and facets.`,
  ),
});

type SearchInputValues = z.infer<typeof SearchInput>;

/**
 * Zero-hit guidance: one fragment per filter in play, each routing to a call.
 * `textSearched` is false for query `*`, which matches every artwork, so
 * rewording it cannot help.
 */
function zeroHitFragments(input: SearchInputValues, textSearched: boolean): string[] {
  const fragments = ['No artworks matched.'];
  const vocabularies = VOCABULARY_FILTERS.filter((name) => input[name] !== undefined);
  if (vocabularies.length > 0) {
    fragments.push(
      `Check filter values with artic_lookup_vocabulary (vocabulary ${vocabularies.map((name) => `"${name}"`).join(', ')}). Use whole values. Case, apostrophe and dash variants, and repeated spaces are ignored.`,
    );
  }
  if (input.artist) {
    fragments.push(
      hasInnerArtistAnd(input.artist)
        ? 'Partners may have separate credits. Try one partner alone, such as artist "Ray Eames".'
        : 'Resolve the name with artic_search_artists and pass artist_id instead.',
    );
  }
  if (input.artist_id !== undefined) {
    fragments.push(
      'Confirm the id with artic_search_artists (ids mode); an agent with no artworks matches nothing.',
    );
  }
  if (input.query && textSearched) {
    fragments.push(
      input.query.split(/\s+/).length >= 3
        ? 'All words must match; try fewer words or quote an exact phrase.'
        : 'Check the spelling of the query text, or try a broader term.',
    );
  }
  const flags = SCOPE_FLAGS.filter((flag) => input[flag]);
  if (flags.length > 0) fragments.push(`Drop ${flags.join(' / ')} to widen the set.`);
  if (input.year_from !== undefined || input.year_to !== undefined) {
    fragments.push(
      'Widen year_from/year_to; a work matches when its date span overlaps the range.',
    );
  }
  const hasHeight = input.height_from !== undefined || input.height_to !== undefined;
  const hasWidth = input.width_from !== undefined || input.width_to !== undefined;
  if (hasHeight || hasWidth) {
    const axes =
      hasHeight && hasWidth
        ? 'height_from/height_to and width_from/width_to'
        : hasHeight
          ? 'height_from/height_to'
          : 'width_from/width_to';
    fragments.push(`Widen or omit ${axes}; indexed values are whole centimetres rounded down.`);
  }
  if (input.publishing_level) fragments.push('Drop publishing_level to include all record levels.');
  for (const field of HISTORY_FIELDS) {
    if (input[field]) fragments.push(`Try a different search in ${field} or omit that filter.`);
  }
  if (input.provenance && !input.provenance_text) {
    fragments.push(
      `Drop provenance "${input.provenance}" to include works whose record carries ${input.provenance === 'recorded' ? 'no ' : ''}provenance text.`,
    );
  }
  return fragments;
}

export const searchArtworks = tool('artic_search_artworks', {
  title: 'Search artworks',
  description:
    'Search the Art Institute of Chicago collection by text and structured filters (including height and width in whole centimetres), ranked by relevance or sorted by date or acquisition year. Text matches all words across titles, artists, descriptions, provenance, and other catalog fields; common English words such as the and of, and punctuation standing alone, are ignored. Filters combine with AND. Vocabulary filters match whole values, ignoring case, apostrophe and dash variants, and repeated spaces. Size filters match any measurement on a work (diameter counts when height or width is absent) and exclude works without structured dimensions. Results reach the first 1,000 matches; narrow with filters for more. Set limit to 0 with facets to get only counts. Use artic_lookup_vocabulary for filter values and artic_get_artworks for full records.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: SearchInput,
  output: z.object({
    artworks: z
      .array(z.object(artworkSummaryShape).describe('One matching artwork.'))
      .describe('Matching artworks on this page, in ranked or sorted order.'),
    facets: z
      .object({
        department: facetValues('department'),
        artwork_type: facetValues('artwork_type'),
        style: facetValues('style', OVERLAPPING),
        subject: facetValues('subject', OVERLAPPING),
        classification: facetValues('classification', OVERLAPPING),
        material: facetValues('material', OVERLAPPING),
        technique: facetValues('technique', OVERLAPPING),
        theme: facetValues('theme', OVERLAPPING),
        place_of_origin: facetValues('place_of_origin'),
        gallery: facetValues(
          'gallery',
          ' Only works on view carry a gallery, each at most one, so the counts cover on-view works alone.',
        ),
        artist: z
          .array(
            z
              .object({
                artist_id: z.number().describe('Agent id; pass it back as the artist_id filter.'),
                name: z
                  .string()
                  .optional()
                  .describe('Artist name as written; absent when the museum record carries none.'),
                count: z.number().describe('Matching artworks crediting this artist.'),
              })
              .describe('One artist facet row.'),
          )
          .optional()
          .describe('Top artists over the filtered set, most common first.'),
      })
      .optional()
      .describe(
        'Counts over the filtered set for each requested facet; present only when facets were requested.',
      ),
    page: z.number().describe('Page returned (1-based).'),
    has_more: z.boolean().describe('True when more matches exist beyond this page.'),
    next_page: z
      .number()
      .optional()
      .describe(
        'Page to request next; absent when nothing remains or the next page would start past match 1,000.',
      ),
    sort_applied: z
      .enum(['relevance', 'popularity', 'date_asc', 'date_desc', 'acquired_desc', 'acquired_asc'])
      .describe(
        'Order applied; popularity when relevance was requested without query text (the museum popularity ranking).',
      ),
    license_text: z.string().describe('License statement from the API for this data, verbatim.'),
  }),
  enrichment: {
    totalCount: z.number().describe('Matches for the query and filters, before paging.'),
    truncated: z.boolean().describe('True when more matches exist beyond this page.'),
    shown: z.number().describe('Rows returned on this page.'),
    cap: z.number().describe('The limit applied to this page.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when nothing matched, more pages exist, the page was shortened at match 1,000, the reachable window is exhausted, has_image returned rows with no primary image, a row has an image of unknown width, or acquisition or size filters excluded works without structured values.',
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
        'Put a word or number in query, or omit query to list artworks by the other filters alone.',
    },
    {
      reason: 'artist_without_terms',
      code: JsonRpcErrorCode.ValidationError,
      when: 'artist contains no letter, number or symbol such as © or ★. The wildcard * works only in query.',
      retryable: false,
      severity: 'notice',
      recovery: 'Enter an artist or culture name, such as Claude Monet, or omit artist.',
    },
    {
      reason: 'history_without_terms',
      code: JsonRpcErrorCode.ValidationError,
      when: 'provenance_text or exhibition_text has no searchable term, including a lone *.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Supply words in provenance_text or exhibition_text, or omit the filter. Use provenance "recorded" to find any provenance text.',
    },
    {
      reason: 'conflicting_provenance',
      code: JsonRpcErrorCode.ValidationError,
      when: 'provenance_text requires recorded text but provenance is unrecorded.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Omit provenance_text to find records without text, or omit provenance to search the text.',
    },
    {
      reason: 'page_beyond_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The page starts past match 1,000, the last reachable one: (page - 1) times the applied limit is 1,000 or more.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Only the first 1,000 matches of a search are reachable. Narrow artic_search_artworks with filters such as department, artwork_type, or year_from, using values from artic_lookup_vocabulary, and start again at page 1.',
    },
    {
      reason: 'invalid_year_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'year_from is later than year_to, or acquired_from is later than acquired_to.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Set year_from at or below year_to and acquired_from at or below acquired_to; use negative years for BCE, for example year_from -500.',
    },
    {
      reason: 'conflicting_acquisition_year',
      code: JsonRpcErrorCode.ValidationError,
      when: 'acquisition_year is unrecorded with acquired_from or acquired_to.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Remove acquired_from and acquired_to to find works with no recorded acquisition year, or omit acquisition_year to search by range.',
    },
    {
      reason: 'invalid_dimension_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'height_from is greater than height_to, or width_from is greater than width_to.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Set height_from at or below height_to and width_from at or below width_to, in whole centimetres.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The Art Institute API throttled this server and retries ran out, or the shared request queue could not start the call in time.',
      retryable: true,
      recovery:
        'Wait about a minute, then retry artic_search_artworks. Request one page at a time and use facets for counts.',
      thrownBy: 'service',
    },
    {
      reason: 'request_blocked',
      code: JsonRpcErrorCode.Forbidden,
      when: "The Art Institute API's firewall blocked the request, as it does for markup or script-like text and for bursts of traffic.",
      retryable: false,
      recovery:
        'Remove markup or script-like text, such as HTML tags, from query and the other text filters, then call artic_search_artworks again; if they hold none, wait about a minute first.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected_query',
      code: JsonRpcErrorCode.InternalError,
      when: 'The Art Institute API rejected a request this server built from valid inputs.',
      retryable: false,
      recovery:
        'Retry with fewer filters, or search with artic_search_artworks using query text alone; the server built a query the API rejected.',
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
        'query holds no word or number to search for; try words such as "water lilies".',
      );
    }
    if (input.artist && classifyQuery(input.artist) !== 'terms') {
      throw ctx.fail('artist_without_terms', 'artist contains no searchable name.');
    }
    for (const field of HISTORY_FIELDS) {
      const value = input[field];
      if (value && classifyQuery(value) !== 'terms') {
        throw ctx.fail('history_without_terms', `${field} needs a searchable term.`);
      }
    }
    if (input.provenance_text && input.provenance === 'unrecorded') {
      throw ctx.fail(
        'conflicting_provenance',
        'Searching provenance_text requires a record with provenance text.',
      );
    }
    const { firstMatch, position } = pageWindow(input.page, input.limit);
    if (position === 'beyond') {
      throw ctx.fail(
        'page_beyond_window',
        `Page ${input.page} with limit ${input.limit} starts at match ${firstMatch}, past the first 1,000.`,
      );
    }
    if (
      input.year_from !== undefined &&
      input.year_to !== undefined &&
      input.year_from > input.year_to
    ) {
      throw ctx.fail(
        'invalid_year_range',
        `year_from ${input.year_from} is later than year_to ${input.year_to}.`,
      );
    }
    const hasAcquisitionRange =
      input.acquired_from !== undefined || input.acquired_to !== undefined;
    if (hasAcquisitionRange && input.acquisition_year === 'unrecorded') {
      throw ctx.fail(
        'conflicting_acquisition_year',
        'acquisition_year "unrecorded" conflicts with acquired_from or acquired_to because a range requires a recorded year.',
      );
    }
    if (
      input.acquired_from !== undefined &&
      input.acquired_to !== undefined &&
      input.acquired_from > input.acquired_to
    ) {
      throw ctx.fail(
        'invalid_year_range',
        `acquired_from ${input.acquired_from} is later than acquired_to ${input.acquired_to}.`,
      );
    }
    const hasHeightRange = input.height_from !== undefined || input.height_to !== undefined;
    const hasWidthRange = input.width_from !== undefined || input.width_to !== undefined;
    if (
      input.height_from !== undefined &&
      input.height_to !== undefined &&
      input.height_from > input.height_to
    ) {
      throw ctx.fail(
        'invalid_dimension_range',
        `height_from ${input.height_from} is greater than height_to ${input.height_to}.`,
      );
    }
    if (
      input.width_from !== undefined &&
      input.width_to !== undefined &&
      input.width_from > input.width_to
    ) {
      throw ctx.fail(
        'invalid_dimension_range',
        `width_from ${input.width_from} is greater than width_to ${input.width_to}.`,
      );
    }

    // `*` matches every artwork, so it searches like an omitted query: no text condition, popularity order.
    const result = await getAicService().searchArtworks(
      queryKind === 'match_all' ? { ...input, query: undefined } : input,
      ctx,
    );
    const paging = pageInfo(result.total, input.page, input.limit);
    const shown = result.artworks.length;
    ctx.enrich.total(result.total);
    ctx.enrich({ shown });

    const fragments = clampNotice(ctx, searchArtworks.name, requestedLimit, input.limit);
    if (queryKind === 'match_all') fragments.push(MATCH_ALL_NOTICE);
    if (result.total === 0) {
      fragments.push(...zeroHitFragments(input, queryKind === 'terms'));
    } else if (input.limit === 0) {
      fragments.push(
        `Counts only (limit 0); set limit between 1 and ${PAGE_MAX} to list the matching artworks.`,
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
    // has_image also matches works whose only images are alternates; rows carry the primary image alone.
    const noPrimaryImage = input.has_image ? result.artworks.filter((row) => !row.image) : [];
    if (noPrimaryImage.length > 0) {
      fragments.push(
        `No primary image for id ${noPrimaryImage.map((row) => row.id).join(', ')}; artic_get_artworks returns a work's alternate views as alt_images.`,
      );
    }
    const unsized = result.artworks.filter(
      (row) => row.image && sourceWidth(row.image.width) === undefined,
    );
    if (unsized.length > 0) {
      fragments.push(
        `No width is recorded for the primary image of id ${unsized.map((row) => row.id).join(', ')}; ${unsizedUrlClause(unsized.length)}.`,
      );
    }
    if (hasAcquisitionRange) {
      fragments.push(
        'Works with no recorded acquisition fiscal year are excluded; list them with acquisition_year "unrecorded" and no acquired_from or acquired_to.',
      );
    } else if (result.total === 0 && input.acquisition_year) {
      fragments.push(
        `Drop acquisition_year "${input.acquisition_year}" to include works ${input.acquisition_year === 'recorded' ? 'without' : 'with'} a recorded acquisition year.`,
      );
    }
    if (hasHeightRange && hasWidthRange) {
      fragments.push(
        'Works missing a structured height or width (with diameter counting when either is absent) are excluded.',
      );
    } else if (hasHeightRange) {
      fragments.push('Works with no structured height or diameter are excluded.');
    } else if (hasWidthRange) {
      fragments.push('Works with no structured width or diameter are excluded.');
    }
    const notice = fragments.join(' ');
    if (paging.has_more) ctx.enrich.truncated({ shown, cap: input.limit, guidance: notice });
    else if (notice) ctx.enrich.notice(notice);

    return {
      artworks: result.artworks,
      ...(result.facets ? { facets: result.facets } : {}),
      page: input.page,
      has_more: paging.has_more,
      ...(paging.next_page !== undefined ? { next_page: paging.next_page } : {}),
      sort_applied: result.sort_applied,
      license_text: result.license_text,
    };
  },

  format: (result) => {
    const paging = [
      `**Page:** ${result.page}`,
      `**Sort applied:** ${result.sort_applied}`,
      `**More matches:** ${yesNo(result.has_more)}`,
    ];
    if (result.next_page !== undefined) paging.push(`**Next page:** ${result.next_page}`);
    const lines = [`# Artworks (${result.artworks.length} on this page)`, paging.join(' · ')];

    if (result.artworks.length === 0) lines.push('', 'No artwork rows on this page.');
    for (const artwork of result.artworks) {
      lines.push('', `## ${titleText(artwork.title)} (id ${artwork.id})`, ...summaryLines(artwork));
    }

    if (result.facets) {
      lines.push('', '## Facets');
      for (const name of FACETS) {
        if (name === 'artist') continue;
        const values = result.facets[name];
        if (!values) continue;
        lines.push('', `### ${name}`);
        if (values.length === 0) lines.push('No values.');
        for (const entry of values) lines.push(`- ${inlineSafe(entry.value)} (${entry.count})`);
      }
      if (result.facets.artist) {
        lines.push('', '### artist');
        if (result.facets.artist.length === 0) lines.push('No values.');
        for (const entry of result.facets.artist) {
          const name = entry.name ? inlineSafe(entry.name) : '(name not recorded)';
          lines.push(`- ${name} · artist_id ${entry.artist_id} (${entry.count})`);
        }
      }
    }

    lines.push('', '## License', quoteBlock(result.license_text));
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
