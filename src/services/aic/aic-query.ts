/**
 * @fileoverview Elasticsearch clauses shared by the museum's search endpoints.
 * @module services/aic/aic-query
 */

import { normalizePhraseQuotes, rankingText, withoutStopWords } from './aic-text.js';

/** `{ q }` carrying the query's ranking text, or nothing when no ranking text remains. */
export function rankingParam(query: string | undefined): { q?: string } {
  const q = query === undefined ? '' : rankingText(normalizePhraseQuotes(query));
  return q ? { q } : {};
}

/**
 * The `simple_query_string` must clause. Matched curly double quotes and
 * guillemets normalize to straight quotes first (`normalizePhraseQuotes`). Over
 * every field (no `fields`) it then sends the query without its stop words and
 * lone punctuation or symbol words, including words beside parentheses or an
 * AND operator (`withoutStopWords`), which the keyword fields would hold as
 * required terms no record carries; named text fields drop both on their own,
 * so a query with `fields` goes with normalized phrase quotes only.
 */
export function simpleQuery(query: string, fields?: readonly string[]): Record<string, unknown> {
  const normalized = normalizePhraseQuotes(query);
  return {
    simple_query_string: {
      query: fields ? normalized : withoutStopWords(normalized),
      ...(fields ? { fields } : {}),
      default_operator: 'and',
    },
  };
}

/** `{ query: { bool: { must?, filter?, must_not? } } }`, or nothing when there are no clauses. */
export function boolQuery(
  must: readonly unknown[],
  filter: readonly unknown[],
  mustNot: readonly unknown[] = [],
): Record<string, unknown> {
  if (must.length === 0 && filter.length === 0 && mustNot.length === 0) return {};
  return {
    query: {
      bool: {
        ...(must.length > 0 ? { must } : {}),
        ...(filter.length > 0 ? { filter } : {}),
        ...(mustNot.length > 0 ? { must_not: mustNot } : {}),
      },
    },
  };
}
