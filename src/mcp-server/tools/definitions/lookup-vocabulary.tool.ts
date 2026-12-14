/**
 * @fileoverview `artic_lookup_vocabulary` — lists the values of an artwork
 * vocabulary (departments, types, styles, subjects, and more) with artwork
 * counts, the exact values the `artic_search_artworks` filters accept.
 * @module mcp-server/tools/definitions/lookup-vocabulary.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getAicService } from '@/services/aic/aic-service.js';
import {
  blankAsUnset,
  booleanInput,
  containsPattern,
  inlineSafe,
  VOCABULARY_FIELDS,
  VOCABULARY_FILTERS,
} from '@/services/aic/aic-text.js';
import { clampNotice, limitInput } from '../result-limit.js';

/** Maximum terms aggregation size served in one call. */
const LIMIT_MAX = 1000;

export const lookupVocabulary = tool('artic_lookup_vocabulary', {
  title: 'Look up collection vocabulary',
  description:
    'List the values of an Art Institute of Chicago collection vocabulary with how many artworks carry each, most common first, optionally narrowed by a substring. Each value passes to the artic_search_artworks filter of the same name exactly as listed (case is ignored). Counts here span the whole collection; for counts within a filtered set of artworks, request facets from artic_search_artworks.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    vocabulary: z
      .enum(VOCABULARY_FILTERS)
      .describe(
        'Vocabulary to list; its values feed the artic_search_artworks filter of the same name.',
      ),
    contains: blankAsUnset(z.string().trim().max(60).optional()).describe(
      'Case- and accent-insensitive substring the values must contain, such as "impress" for Impressionism and Post-Impressionism, or "applique" for appliqué (technique). Omit to list the most common values.',
    ),
    public_domain_only: booleanInput(z.boolean().default(false)).describe(
      'Count only public-domain artworks.',
    ),
    limit: limitInput(25, 1, LIMIT_MAX).describe(
      'Requested values, most common first. At most 1,000 are returned. Narrow with contains for more specific values.',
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
      .describe('Values, most common first.'),
  }),
  enrichment: {
    truncated: z.boolean().describe('True when more values exist beyond the limit.'),
    shown: z.number().describe('Values returned.'),
    cap: z.number().describe('The limit applied.'),
    notice: z
      .string()
      .optional()
      .describe('Guidance when no value matched or the list was capped.'),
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
    const cap = Math.min(input.limit, LIMIT_MAX);
    ctx.enrich({ truncated: false, shown: 0, cap });

    const result = await getAicService().aggregate(
      VOCABULARY_FIELDS[input.vocabulary],
      {
        size: cap,
        include: input.contains ? containsPattern(input.contains) : undefined,
        public_domain_only: input.public_domain_only,
      },
      ctx,
    );
    const values = result.buckets.map((bucket) => ({
      value: bucket.key,
      artwork_count: bucket.doc_count,
    }));

    const fragments = clampNotice(ctx, lookupVocabulary.name, input.limit, cap);
    const truncated = result.sum_other_doc_count > 0;
    if (truncated) {
      fragments.push(
        cap === LIMIT_MAX
          ? 'More values exist: narrow with contains.'
          : 'More values exist: raise limit (up to 1,000) or narrow with contains.',
      );
    }
    if (values.length === 0) {
      let notice = `No ${input.vocabulary} values were returned; retry artic_lookup_vocabulary, or search artic_search_artworks with query text instead.`;
      if (input.contains) {
        // A notice is authored Markdown that structuredContent carries as-is, so caller text stays out of it.
        notice = `No ${input.vocabulary} value contains the given text. Call artic_lookup_vocabulary without contains to see the most common values.`;
      } else if (input.public_domain_only) {
        notice = `No ${input.vocabulary} values were returned for public-domain works; call artic_lookup_vocabulary again without public_domain_only to count every artwork.`;
      }
      fragments.push(notice);
    }
    ctx.enrich({ shown: values.length, truncated });
    if (fragments.length) ctx.enrich.notice(fragments.join(' '));

    return { vocabulary: input.vocabulary, filter_param: input.vocabulary, values };
  },

  format: (result) => {
    const lines = [
      `# ${result.vocabulary} values (${result.values.length})`,
      `Pass a value as \`${result.filter_param}\` to artic_search_artworks; case is ignored.`,
      '',
    ];
    if (result.values.length === 0) lines.push('No values.');
    for (const entry of result.values) {
      const unit = entry.artwork_count === 1 ? 'artwork' : 'artworks';
      lines.push(`- ${inlineSafe(entry.value)} (${entry.artwork_count} ${unit})`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
