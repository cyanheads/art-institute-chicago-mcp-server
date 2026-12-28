/**
 * @fileoverview `artic_lookup_vocabulary` — lists the values of an artwork
 * vocabulary (departments, types, styles, subjects, and more) with artwork
 * counts, the exact values the `artic_search_artworks` filters accept.
 * @module mcp-server/tools/definitions/lookup-vocabulary.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getAicService, VOCABULARY_MAX } from '@/services/aic/aic-service.js';
import {
  blankAsUnset,
  booleanInput,
  containsPattern,
  inlineSafe,
  numberInput,
  VOCABULARY_FIELDS,
  VOCABULARY_FILTERS,
} from '@/services/aic/aic-text.js';
import { clampNotice, limitInput, wholeNumber } from '../result-limit.js';

const LIMIT_MAX_TEXT = VOCABULARY_MAX.toLocaleString('en-US');

export const lookupVocabulary = tool('artic_lookup_vocabulary', {
  title: 'Look up collection vocabulary',
  description:
    'List the values of an Art Institute of Chicago collection vocabulary with how many artworks carry each, most common first, optionally narrowed by a substring. Pass the whole value to the artic_search_artworks filter of the same name. Both tools ignore case, apostrophe and dash variants, and repeated spaces. Counts here span the whole collection. For counts within a filtered set of artworks, request facets from artic_search_artworks.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    vocabulary: z
      .enum(VOCABULARY_FILTERS)
      .describe(
        'Vocabulary to list; its values feed the artic_search_artworks filter of the same name.',
      ),
    contains: blankAsUnset(z.string().trim().max(60).optional()).describe(
      'Case- and accent-insensitive substring, such as "impress" for Impressionism and Post-Impressionism or "applique" for appliqué (technique). Straight and curly apostrophes match, as do hyphens and dashes. Whitespace runs count as one space. Omit to list the most common values.',
    ),
    public_domain_only: booleanInput(z.boolean().default(false)).describe(
      'Count only public-domain artworks.',
    ),
    limit: limitInput(25, 1, VOCABULARY_MAX).describe(
      `Requested values, most common first. At most ${LIMIT_MAX_TEXT} are returned.`,
    ),
    offset: numberInput(wholeNumber(0).meta({ type: 'integer' }).default(0)).describe(
      'Values to skip, counted from the most common in the list that vocabulary, contains, and public_domain_only select. Pass next_offset back with those three unchanged to continue; limit may differ between pages.',
    ),
  }),
  output: z.object({
    vocabulary: z.enum(VOCABULARY_FILTERS).describe('The vocabulary listed.'),
    filter_param: z
      .enum(VOCABULARY_FILTERS)
      .describe('The artic_search_artworks parameter that accepts these values as listed.'),
    values: z
      .array(
        z
          .object({
            value: z
              .string()
              .describe(
                'Value as the index stores it (place values are lower-case without accents); pass it back verbatim.',
              ),
            artwork_count: z.number().describe('Artworks carrying this value.'),
          })
          .describe('One vocabulary value and its artwork count.'),
      )
      .describe('Values on this page, most common first.'),
    next_offset: z
      .number()
      .optional()
      .describe(
        'Offset that continues this list after this page; absent when no value follows it.',
      ),
  }),
  enrichment: {
    truncated: z
      .boolean()
      .describe(
        `True when more values exist after this page, at next_offset or beyond the ${LIMIT_MAX_TEXT} values one list holds.`,
      ),
    shown: z.number().describe('Values returned.'),
    cap: z.number().describe('The limit applied.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when no value matched, more values follow, the offset is past the last value, or the limit was reduced.',
      ),
  },
  errors: [
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The Art Institute API throttled this server and retries ran out, or the shared request queue could not start the call in time.',
      retryable: true,
      recovery:
        'Wait about a minute, then retry artic_lookup_vocabulary. Reuse the returned values across searches.',
      thrownBy: 'service',
    },
    {
      reason: 'request_blocked',
      code: JsonRpcErrorCode.Forbidden,
      when: "The Art Institute API's firewall blocked the request, as it does for markup or script-like text and for bursts of traffic.",
      retryable: false,
      recovery:
        'Remove markup or script-like text, such as HTML tags, from contains, then call artic_lookup_vocabulary again; if it holds none, wait about a minute first.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected_query',
      code: JsonRpcErrorCode.InternalError,
      when: 'The Art Institute API rejected a request this server built from valid inputs.',
      retryable: false,
      recovery:
        'Retry artic_lookup_vocabulary without contains or public_domain_only; the server built a query the API rejected.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const cap = Math.min(input.limit, VOCABULARY_MAX);
    ctx.enrich({ truncated: false, shown: 0, cap });

    const result = await getAicService().aggregate(
      VOCABULARY_FIELDS[input.vocabulary],
      {
        include: input.contains ? containsPattern(input.contains) : undefined,
        public_domain_only: input.public_domain_only,
      },
      ctx,
    );
    const listed = result.buckets.length;
    const values = result.buckets
      .slice(input.offset, input.offset + cap)
      .map((bucket) => ({ value: bucket.key, artwork_count: bucket.doc_count }));
    const end = input.offset + values.length;
    const nextOffset = end < listed ? end : undefined;
    // The upstream holds values past the VOCABULARY_MAX it listed; no offset reaches them.
    const incomplete = result.sum_other_doc_count > 0;

    const fragments = clampNotice(ctx, lookupVocabulary.name, input.limit, cap);
    if (listed === 0) {
      let notice = `No ${input.vocabulary} values were returned; search artic_search_artworks with query text instead.`;
      if (input.contains) {
        // A notice is authored Markdown that structuredContent carries as-is, so caller text stays out of it.
        notice = `No ${input.vocabulary} value contains the given text. Call artic_lookup_vocabulary without contains to see the most common values.`;
      } else if (input.public_domain_only) {
        notice = `No ${input.vocabulary} values were returned for public-domain works; call artic_lookup_vocabulary again without public_domain_only to count every artwork.`;
      }
      fragments.push(notice);
    } else if (values.length === 0) {
      fragments.push(
        incomplete
          ? `Offset ${input.offset} is past the ${listed} values one list holds, and more exist beyond them: narrow with contains.`
          : `Offset ${input.offset} is past the last value (${listed} in this list); call again with a lower offset.`,
      );
    } else if (nextOffset !== undefined) {
      // A list holds at most VOCABULARY_MAX values, so a value follows only a page under that cap.
      fragments.push(
        `More values: call again with offset ${nextOffset}, or raise limit (up to ${LIMIT_MAX_TEXT}).`,
      );
    } else if (incomplete) {
      fragments.push(
        `More values exist beyond the ${LIMIT_MAX_TEXT} one list holds: narrow with contains.`,
      );
    }
    ctx.enrich({ shown: values.length, truncated: nextOffset !== undefined || incomplete });
    if (fragments.length) ctx.enrich.notice(fragments.join(' '));

    return {
      vocabulary: input.vocabulary,
      filter_param: input.vocabulary,
      values,
      ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
    };
  },

  format: (result) => {
    const lines = [
      `# ${result.vocabulary} values (${result.values.length})`,
      `Pass a value as \`${result.filter_param}\` to artic_search_artworks. Case, apostrophe and dash variants, and repeated spaces are ignored.`,
    ];
    if (result.next_offset !== undefined) lines.push(`**Next offset:** ${result.next_offset}`);
    lines.push('');
    if (result.values.length === 0) lines.push('No values.');
    for (const entry of result.values) {
      const unit = entry.artwork_count === 1 ? 'artwork' : 'artworks';
      lines.push(`- ${inlineSafe(entry.value)} (${entry.artwork_count} ${unit})`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
