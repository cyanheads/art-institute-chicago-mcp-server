/**
 * @fileoverview Tests for the `artic_lookup_vocabulary` tool driven through a
 * real `AicService` over a fake `fetch`: input normalization, the aggregation
 * request, enrichment on the zero-result and under-cap pages, truncation and
 * zero-value guidance, upstream failure classes, and `format()` safety.
 * @module tests/tools/lookup-vocabulary.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lookupVocabulary } from '@/mcp-server/tools/definitions/lookup-vocabulary.tool.js';
import { disposeAicService } from '@/services/aic/aic-service.js';
import { containsPattern, VOCABULARY_FIELDS } from '@/services/aic/aic-text.js';
import {
  GET_QUERY_LIMIT,
  jsonResponder,
  POST_BODY_LIMIT,
  queryStringBytes,
  scriptedFetch,
  searchBodyOf,
  searchCallOf,
  urlOfCall,
} from '../fixtures/aic-service-kit.js';
import {
  errorOf,
  HOSTILE_INLINE,
  HOSTILE_INLINE_RENDERED,
  HOSTILE_INLINE_TEXT,
  hasNoUnsafeCharacters,
  installAicService,
  recoveryFor,
  structuredOf,
  textOf,
  UPSTREAM_FAILURES,
} from '../fixtures/aic-tool-kit.js';
import { aggregationEnvelope, envelope } from '../fixtures/aic-upstream.js';
import { bulletItem, markdownBlocks, markdownText } from '../fixtures/markdown.js';

type VocabularyRun = {
  cap: number;
  filter_param?: string;
  next_offset?: number;
  notice?: string;
  shown: number;
  truncated: boolean;
  values: { artwork_count: number; value: string }[];
  vocabulary: string;
};

afterEach(() => disposeAicService());

const bucketBody = (fetchFake: ReturnType<typeof scriptedFetch>, call = 0) =>
  searchBodyOf(urlOfCall(fetchFake, call)) as {
    aggs: { v: { terms: { field: string; include?: string; size: number } } };
    limit: number;
    query?: unknown;
  };

/** Every text block of a run: `format()` output, then the enrichment trailer. */
const allTextOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');

/**
 * `size` buckets in the API's order: counts descending, tied counts by value ascending. The
 * count drops by one every `run` values, so a run of 58 ties spans value 1,000 (index 999).
 */
const tiedList = (size: number, run = 58) =>
  Array.from({ length: size }, (_, index) => ({
    key: `value ${String(index).padStart(5, '0')}`,
    doc_count: 100_000 - Math.floor(index / run),
  }));

describe('artic_lookup_vocabulary input', () => {
  it.each(Object.entries(VOCABULARY_FIELDS))('aggregates %s over %s', async (vocabulary, field) => {
    const fetchFake = installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    await runToolContract(lookupVocabulary, { vocabulary } as never);
    expect(bucketBody(fetchFake).aggs.v.terms.field).toBe(field);
  });

  it('requests the whole list for the default limit, with no include and no query', async () => {
    const fetchFake = installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    await runToolContract(lookupVocabulary, { vocabulary: 'department' });
    const body = bucketBody(fetchFake);
    expect(body.limit).toBe(0);
    expect(body.aggs.v.terms.size).toBe(10000);
    expect(body.aggs.v.terms).not.toHaveProperty('include');
    expect(body).not.toHaveProperty('query');
  });

  it('compiles contains into a case- and accent-insensitive include regex, trimmed', async () => {
    const fetchFake = installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    await runToolContract(lookupVocabulary, { vocabulary: 'style', contains: '  Impress  ' });
    expect(bucketBody(fetchFake).aggs.v.terms.include).toBe(containsPattern('Impress'));
  });

  it('escapes regex metacharacters in contains so they match literally', async () => {
    const fetchFake = installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    await runToolContract(lookupVocabulary, { vocabulary: 'style', contains: 'a.b(c)*' });
    const include = bucketBody(fetchFake).aggs.v.terms.include ?? '';
    expect(include).toBe(containsPattern('a.b(c)*'));
    expect(new RegExp(`^${include}$`).test('A.B(C)*')).toBe(true);
    expect(new RegExp(`^${include}$`).test('axbcc')).toBe(false);
  });

  it('sends one request for an accented and an unaccented contains, the second from cache', async () => {
    const fetchFake = installAicService(
      scriptedFetch(
        jsonResponder(aggregationEnvelope('v', [{ key: "cote d'ivoire", doc_count: 53 }])),
      ),
    );
    const accented = await runToolContract(lookupVocabulary, {
      vocabulary: 'place_of_origin',
      contains: 'côte',
    });
    const plain = await runToolContract(lookupVocabulary, {
      vocabulary: 'place_of_origin',
      contains: 'cote',
    });
    expect(fetchFake).toHaveBeenCalledTimes(1);
    expect(bucketBody(fetchFake).aggs.v.terms.include).toBe(containsPattern('cote'));
    for (const result of [accented, plain]) {
      expect(structuredOf<VocabularyRun>(result).values).toEqual([
        { value: "cote d'ivoire", artwork_count: 53 },
      ]);
      expect(textOf(result)).toContain("- cote d'ivoire (53 artworks)");
    }
  });

  it('pages a typography-insensitive lookup from one cached aggregation with original counts', async () => {
    const buckets = [
      { key: "world's fairs", doc_count: 481 },
      { key: "Chicago World's Fairs", doc_count: 452 },
    ];
    const fetchFake = installAicService(
      scriptedFetch(jsonResponder(aggregationEnvelope('v', buckets))),
    );
    const input = { vocabulary: 'subject', limit: 1 } as const;
    const first = await runToolContract(lookupVocabulary, {
      ...input,
      contains: 'wórld’s\u00a0 fairs',
    });
    const next = await runToolContract(lookupVocabulary, {
      ...input,
      contains: "world's fairs",
      offset: 1,
    });
    const end = await runToolContract(lookupVocabulary, {
      ...input,
      contains: 'world‘s fairs',
      offset: 2,
    });
    expect(fetchFake).toHaveBeenCalledTimes(1);
    const include = bucketBody(fetchFake).aggs.v.terms.include;
    expect(include).toContain("['‘’]");
    expect(structuredOf<VocabularyRun>(first)).toMatchObject({
      next_offset: 1,
      values: [{ value: "world's fairs", artwork_count: 481 }],
    });
    expect(textOf(first)).toContain("world's fairs (481 artworks)");
    expect(structuredOf<VocabularyRun>(next)).toMatchObject({
      truncated: false,
      values: [{ value: "Chicago World's Fairs", artwork_count: 452 }],
    });
    expect(textOf(next)).toContain("Chicago World's Fairs (452 artworks)");
    expect(structuredOf<VocabularyRun>(end)).toMatchObject({ values: [], shown: 0 });
    expect(allTextOf(end)).toContain('past the last value');
  });

  /** `o` has the longest letter class; a short contains stays a GET, a long one posts. */
  it.each([
    ['a short word', 'applique', 'GET'],
    ['the longest letter class', 'o'.repeat(60), 'POST'],
    ['alternating vowels', 'oe'.repeat(30), 'POST'],
    ['alternating dashes and accented letters', '–ó'.repeat(30), 'POST'],
    ['realistic text', 'black-and-white photography with gelatin silver and ink wash', 'POST'],
    ['title-case letters', 'ǅ'.repeat(60), 'GET'],
    ['fullwidth letters', 'Ａ'.repeat(60), 'GET'],
  ])('sends a contains of %s inside the firewall limits', async (_name, contains, method) => {
    const fetchFake = installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    await runToolContract(lookupVocabulary, {
      vocabulary: 'classification',
      contains,
      public_domain_only: true,
      limit: 100,
    });
    const call = searchCallOf(fetchFake);
    expect(call.method).toBe(method);
    expect((call.body.aggs as typeof call.body).v).toMatchObject({
      terms: { include: containsPattern(contains) },
    });
    if (call.method === 'GET')
      expect(queryStringBytes(call.url)).toBeLessThanOrEqual(GET_QUERY_LIMIT);
    else expect(Buffer.byteLength(String(call.init.body))).toBeLessThan(POST_BODY_LIMIT);
  });

  it.each(['', '   ', '\t\n'])('reads blank contains %j as unset', async (contains) => {
    const fetchFake = installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    const result = await runToolContract(lookupVocabulary, { vocabulary: 'theme', contains });
    expect(result.isError).toBeUndefined();
    expect(bucketBody(fetchFake).aggs.v.terms).not.toHaveProperty('include');
  });

  it('restricts the count to public-domain works only when asked', async () => {
    const fetchFake = installAicService(
      scriptedFetch(
        jsonResponder(aggregationEnvelope('v', [])),
        jsonResponder(aggregationEnvelope('v', [])),
      ),
    );
    await runToolContract(lookupVocabulary, { vocabulary: 'department', public_domain_only: true });
    await runToolContract(lookupVocabulary, {
      vocabulary: 'department',
      public_domain_only: false,
    });
    expect(bucketBody(fetchFake, 0).query).toEqual({
      bool: { filter: [{ term: { is_public_domain: true } }] },
    });
    expect(bucketBody(fetchFake, 1)).not.toHaveProperty('query');
  });

  it('reads a number and a boolean sent as strings as the values they spell', async () => {
    const page = aggregationEnvelope('v', [{ key: 'oil', doc_count: 3 }], 7);
    const spelledFetch = installAicService(scriptedFetch(jsonResponder(page)));
    const spelled = await runToolContract(lookupVocabulary, {
      vocabulary: 'material',
      contains: 'true',
      public_domain_only: 'true',
      limit: ' 1 ',
    });
    expect(bucketBody(spelledFetch).aggs.v.terms).toMatchObject({
      size: 10000,
      include: containsPattern('true'),
    });
    expect(bucketBody(spelledFetch).query).toEqual({
      bool: { filter: [{ term: { is_public_domain: true } }] },
    });
    installAicService(scriptedFetch(jsonResponder(page)));
    const typed = await runToolContract(lookupVocabulary, {
      vocabulary: 'material',
      contains: 'true',
      public_domain_only: true,
      limit: 1,
    });
    expect(structuredOf<VocabularyRun>(spelled)).toEqual(structuredOf<VocabularyRun>(typed));
    expect(structuredOf<VocabularyRun>(spelled)).toMatchObject({ cap: 1, shown: 1 });
    expect(spelled.content).toEqual(typed.content);
  });

  it('reads "false" as false, never as a non-empty string', async () => {
    const fetchFake = installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    const result = await runToolContract(lookupVocabulary, {
      vocabulary: 'material',
      public_domain_only: 'false',
    });
    expect(result.isError).toBeUndefined();
    expect(bucketBody(fetchFake)).not.toHaveProperty('query');
  });

  it.each([1, 100, 1000, 10000])(
    'requests 10,000 values for limit %i and applies the limit to the page',
    async (limit) => {
      const fetchFake = installAicService(
        scriptedFetch(jsonResponder(aggregationEnvelope('v', []))),
      );
      const out = structuredOf<VocabularyRun>(
        await runToolContract(lookupVocabulary, { vocabulary: 'subject', limit }),
      );
      expect(bucketBody(fetchFake).aggs.v.terms.size).toBe(10000);
      expect(out.cap).toBe(limit);
    },
  );

  it.each([
    ['an unknown vocabulary', { vocabulary: 'nationality' }, 'vocabulary'],
    ['a missing vocabulary', {}, 'vocabulary'],
    ['contains over 60 characters', { vocabulary: 'style', contains: 'x'.repeat(61) }, 'contains'],
    ['limit 0', { vocabulary: 'style', limit: 0 }, 'limit'],
    ['a noncanonical limit', { vocabulary: 'style', limit: '01001' }, 'limit'],
    ['a fractional limit', { vocabulary: 'style', limit: 2.5 }, 'limit'],
    ['a limit string in exponent form', { vocabulary: 'style', limit: '1e2' }, 'limit'],
    ['a negative offset', { vocabulary: 'style', offset: -1 }, 'offset'],
    ['a fractional offset', { vocabulary: 'style', offset: 1.5 }, 'offset'],
    ['a noncanonical offset', { vocabulary: 'style', offset: '01000' }, 'offset'],
    ['an offset string in exponent form', { vocabulary: 'style', offset: '1e3' }, 'offset'],
    ['an offset that spells no number', { vocabulary: 'style', offset: 'next' }, 'offset'],
    [
      'a public_domain_only string of 1',
      { vocabulary: 'style', public_domain_only: '1' },
      'public_domain_only',
    ],
  ])('rejects %s as invalid arguments without calling upstream', async (_name, input, field) => {
    const fetchFake = installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    const result = await runToolContract(lookupVocabulary, input as never);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data.reason).toBe('invalid_arguments');
    expect(JSON.stringify(error.data.issues)).toContain(`"${field}"`);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('accepts contains at exactly 60 characters', async () => {
    installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    const result = await runToolContract(lookupVocabulary, {
      vocabulary: 'style',
      contains: 'x'.repeat(60),
    });
    expect(result.isError).toBeUndefined();
  });
});

describe('artic_lookup_vocabulary output and enrichment', () => {
  it('returns the zero-result page with every required enrichment field', async () => {
    installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    const result = await runToolContract(lookupVocabulary, { vocabulary: 'department' });
    expect(structuredOf<VocabularyRun>(result)).toEqual({
      vocabulary: 'department',
      filter_param: 'department',
      values: [],
      truncated: false,
      shown: 0,
      cap: 25,
      notice:
        'No department values were returned; search artic_search_artworks with query text instead.',
    });
  });

  it('returns the under-cap page with truncated false and no notice', async () => {
    installAicService(
      scriptedFetch(
        jsonResponder(
          aggregationEnvelope('v', [
            { key: 'Prints and Drawings', doc_count: 3 },
            { key: 'Textiles', doc_count: 1 },
          ]),
        ),
      ),
    );
    const result = await runToolContract(lookupVocabulary, { vocabulary: 'department', limit: 10 });
    const out = structuredOf<VocabularyRun>(result);
    expect(out).toEqual({
      vocabulary: 'department',
      filter_param: 'department',
      values: [
        { value: 'Prints and Drawings', artwork_count: 3 },
        { value: 'Textiles', artwork_count: 1 },
      ],
      truncated: false,
      shown: 2,
      cap: 10,
    });
    expect(out).not.toHaveProperty('notice');
  });

  it('reports truncation and how to see the rest when values exist beyond the limit', async () => {
    installAicService(
      scriptedFetch(
        jsonResponder(
          aggregationEnvelope('v', [
            { key: 'Painting', doc_count: 9 },
            { key: 'Print', doc_count: 4 },
            { key: 'Mask', doc_count: 1 },
          ]),
        ),
      ),
    );
    const result = await runToolContract(lookupVocabulary, {
      vocabulary: 'artwork_type',
      limit: 1,
    });
    const notice = 'More values: call again with offset 1, or raise limit (up to 10,000).';
    expect(structuredOf<VocabularyRun>(result)).toMatchObject({
      values: [{ value: 'Painting', artwork_count: 9 }],
      next_offset: 1,
      truncated: true,
      shown: 1,
      cap: 1,
      notice,
    });
    expect(textOf(result)).toContain('**Next offset:** 1');
    expect(allTextOf(result)).toContain(notice);
  });

  it('stays untruncated when the aggregation reports nothing beyond the buckets', async () => {
    installAicService(
      scriptedFetch(
        jsonResponder(aggregationEnvelope('v', [{ key: 'Painting', doc_count: 9 }], 0)),
      ),
    );
    const out = structuredOf<VocabularyRun>(
      await runToolContract(lookupVocabulary, { vocabulary: 'artwork_type', limit: 1 }),
    );
    expect(out.truncated).toBe(false);
    expect(out).not.toHaveProperty('notice');
  });

  it('points at the unfiltered call when nothing matches the contains text', async () => {
    installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    const out = structuredOf<VocabularyRun>(
      await runToolContract(lookupVocabulary, { vocabulary: 'style', contains: 'zzz' }),
    );
    expect(out.values).toEqual([]);
    expect(out.notice).toBe(
      'No style value contains the given text. Call artic_lookup_vocabulary without contains to see the most common values.',
    );
  });

  it('keeps caller text out of the notice, so neither surface carries escapes or markup', async () => {
    installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    const contains = '*bold* [x](y) `code`';
    const result = await runToolContract(lookupVocabulary, { vocabulary: 'style', contains });
    const notice = structuredOf<VocabularyRun>(result).notice;
    expect(notice).not.toContain('\\');
    expect(notice).not.toContain('bold');
    // The enrichment trailer, notice included, is a content block after format()'s.
    const rendered = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    expect(markdownText(rendered)).toContain('No style value contains the given text.');
    expect(markdownText(rendered)).not.toContain('bold');
  });

  it('points at the public-domain restriction when it is the likely cause of an empty list', async () => {
    installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    const out = structuredOf<VocabularyRun>(
      await runToolContract(lookupVocabulary, { vocabulary: 'theme', public_domain_only: true }),
    );
    expect(out.notice).toContain('without public_domain_only');
  });

  it('fails an envelope with no aggregations, retrying it and never caching it', async () => {
    const fetchFake = installAicService(
      scriptedFetch(jsonResponder(envelope([], { total: 133425 }))),
    );
    const result = await runToolContract(lookupVocabulary, { vocabulary: 'gallery' });
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(textOf(result)).toContain('not the expected JSON envelope');
    expect(fetchFake).toHaveBeenCalledTimes(3);
    await runToolContract(lookupVocabulary, { vocabulary: 'gallery' });
    expect(fetchFake).toHaveBeenCalledTimes(6);
  });

  it('stringifies numeric bucket keys', async () => {
    installAicService(
      scriptedFetch(jsonResponder(aggregationEnvelope('v', [{ key: 240, doc_count: 4 }]))),
    );
    const out = structuredOf<VocabularyRun>(
      await runToolContract(lookupVocabulary, { vocabulary: 'gallery' }),
    );
    expect(out.values).toEqual([{ value: '240', artwork_count: 4 }]);
  });

  it.each(Object.keys(VOCABULARY_FIELDS))(
    'names %s as the search filter its values feed, on both surfaces',
    async (vocabulary) => {
      installAicService(
        scriptedFetch(
          jsonResponder(aggregationEnvelope('v', [{ key: 'gold leaf', doc_count: 78 }])),
        ),
      );
      const result = await runToolContract(lookupVocabulary, { vocabulary } as never);
      expect(structuredOf<VocabularyRun>(result).filter_param).toBe(vocabulary);
      expect(textOf(result)).toContain(
        `Pass a value as \`${vocabulary}\` to artic_search_artworks. Case, apostrophe and dash variants, and repeated spaces are ignored.`,
      );
      expect(textOf(result)).not.toContain('query text');
    },
  );

  it('declares filter_param required in the output contract', () => {
    expect(lookupVocabulary.output.safeParse({ vocabulary: 'material', values: [] }).success).toBe(
      false,
    );
    expect(
      lookupVocabulary.output.safeParse({
        vocabulary: 'material',
        filter_param: 'material',
        values: [],
      }).success,
    ).toBe(true);
  });

  it('leaves the cap on the accumulator when the call fails before any result', async () => {
    installAicService(scriptedFetch(jsonResponder({}, 429)));
    const ctx = createMockContext({ errors: lookupVocabulary.errors });
    await expect(
      lookupVocabulary.handler(
        lookupVocabulary.input.parse({ vocabulary: 'style', limit: 7 }),
        ctx,
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RateLimited });
    expect(getEnrichment(ctx)).toEqual({ truncated: false, shown: 0, cap: 7 });
  });
});

describe('artic_lookup_vocabulary format', () => {
  it('renders the same values and counts as structuredContent, singular for one artwork', async () => {
    installAicService(
      scriptedFetch(
        jsonResponder(
          aggregationEnvelope('v', [
            { key: 'Painting', doc_count: 12 },
            { key: 'Mask', doc_count: 1 },
          ]),
        ),
      ),
    );
    const result = await runToolContract(lookupVocabulary, { vocabulary: 'artwork_type' });
    const out = structuredOf<VocabularyRun>(result);
    const text = textOf(result);
    expect(text).toContain('# artwork_type values (2)');
    expect(text).toContain('Pass a value as `artwork_type` to artic_search_artworks');
    for (const entry of out.values) {
      expect(text).toContain(entry.value);
    }
    expect(text).toContain('- Painting (12 artworks)');
    expect(text).toContain('- Mask (1 artwork)');
    const { values, vocabulary, filter_param } = out;
    expect(lookupVocabulary.format?.({ values, vocabulary, filter_param } as never)).toEqual([
      { type: 'text', text },
    ]);
  });

  it('states there are no values on an empty list', async () => {
    installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', []))));
    const result = await runToolContract(lookupVocabulary, { vocabulary: 'style' });
    expect(textOf(result)).toContain('No values.');
  });

  it('escapes brackets and angle brackets, keeps CR/LF as a line break in the item, and strips control characters', async () => {
    installAicService(
      scriptedFetch(
        jsonResponder(aggregationEnvelope('v', [{ key: HOSTILE_INLINE, doc_count: 2 }])),
      ),
    );
    const result = await runToolContract(lookupVocabulary, { vocabulary: 'subject' });
    const text = textOf(result);
    expect(text).toContain(`- ${HOSTILE_INLINE_RENDERED} (2 artworks)`);
    expect(markdownBlocks(text)).toContainEqual(bulletItem(`${HOSTILE_INLINE_TEXT} (2 artworks)`));
    expect(hasNoUnsafeCharacters(text)).toBe(true);
    expect(text.split('\n').some((line) => line.startsWith('# Injected'))).toBe(false);
    expect(structuredOf<VocabularyRun>(result).values[0]?.value).toBe(HOSTILE_INLINE);
  });
});

describe('artic_lookup_vocabulary paging', () => {
  const asValues = (list: { doc_count: number; key: string }[]) =>
    list.map(({ key, doc_count }) => ({ value: key, artwork_count: doc_count }));
  const serve = (list: unknown[], other = 0) =>
    installAicService(scriptedFetch(jsonResponder(aggregationEnvelope('v', list, other))));
  const call = (input: Record<string, unknown>) =>
    runToolContract(lookupVocabulary, { vocabulary: 'subject', ...input } as never);
  const more = (offset: number) =>
    `More values: call again with offset ${offset}, or raise limit (up to 10,000).`;

  it('returns a 2,855-value list whole in one call, with nothing to continue', async () => {
    const list = tiedList(2855);
    serve(list);
    const result = await call({ limit: 2855 });
    expect(structuredOf<VocabularyRun>(result)).toEqual({
      vocabulary: 'subject',
      filter_param: 'subject',
      values: asValues(list),
      truncated: false,
      shown: 2855,
      cap: 2855,
    });
    expect(allTextOf(result)).not.toContain('offset');
  });

  it('pages by 1,000 from one request, naming each next offset on both surfaces', async () => {
    const list = tiedList(2855);
    const fetchFake = serve(list);
    const pages: VocabularyRun[] = [];
    let offset: number | undefined = 0;
    for (let index = 0; offset !== undefined && index < 5; index++) {
      const result = await call({ limit: 1000, offset });
      pages.push(structuredOf<VocabularyRun>(result));
      const next = pages.at(-1)?.next_offset;
      offset = next;
      if (next === undefined) {
        expect(pages.at(-1)).toMatchObject({ shown: 855, truncated: false });
        expect(allTextOf(result)).not.toContain('offset');
      } else {
        expect(pages.at(-1)).toMatchObject({ shown: 1000, truncated: true, notice: more(next) });
        expect(textOf(result)).toContain(`**Next offset:** ${next}`);
        expect(allTextOf(result)).toContain(more(next));
      }
    }
    expect(pages.map((page) => page.next_offset)).toEqual([1000, 2000, undefined]);
    expect(pages.flatMap((page) => page.values)).toEqual(asValues(list));
    // Values 1,000 and 1,001 share a count: the boundary falls inside a run of ties.
    expect([pages[0]?.values.at(-1), pages[1]?.values[0]]).toEqual([
      { value: 'value 00999', artwork_count: 99983 },
      { value: 'value 01000', artwork_count: 99983 },
    ]);
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['333 per page', [333]],
    ['a limit that changes between pages', [999, 1, 1500]],
  ])('rebuilds one full call by following next_offset with %s', async (_name, limits) => {
    const list = tiedList(2855);
    const fetchFake = serve(list);
    const pages: VocabularyRun[] = [];
    let offset: number | undefined = 0;
    for (let index = 0; offset !== undefined && index < 20; index++) {
      pages.push(
        structuredOf<VocabularyRun>(await call({ limit: limits[index % limits.length], offset })),
      );
      offset = pages.at(-1)?.next_offset;
    }
    expect(offset).toBeUndefined();
    expect(pages.flatMap((page) => page.values)).toEqual(asValues(list));
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });

  it('returns the last value alone at the last offset, with nothing to continue', async () => {
    serve(tiedList(2855));
    const out = structuredOf<VocabularyRun>(await call({ limit: 1000, offset: 2854 }));
    expect(out).toEqual({
      vocabulary: 'subject',
      filter_param: 'subject',
      values: [{ value: 'value 02854', artwork_count: 99951 }],
      truncated: false,
      shown: 1,
      cap: 1000,
    });
  });

  it.each([2855, 3000, 1e20, '100000000000000000000'])(
    'returns no values at offset %j, past the end, and names the list length',
    async (offset) => {
      serve(tiedList(2855));
      const result = await call({ limit: 1000, offset });
      const notice = `Offset ${Number(offset)} is past the last value (2855 in this list); call again with a lower offset.`;
      expect(structuredOf<VocabularyRun>(result)).toEqual({
        vocabulary: 'subject',
        filter_param: 'subject',
        values: [],
        truncated: false,
        shown: 0,
        cap: 1000,
        notice,
      });
      expect(textOf(result)).toContain('No values.');
      expect(allTextOf(result)).toContain(notice);
    },
  );

  it('keeps the empty-list guidance when an offset meets an empty list', async () => {
    serve([]);
    const out = structuredOf<VocabularyRun>(await call({ offset: 5, contains: 'zzz' }));
    expect(out).toMatchObject({ values: [], truncated: false, shown: 0 });
    expect(out.notice).toBe(
      'No subject value contains the given text. Call artic_lookup_vocabulary without contains to see the most common values.',
    );
  });

  const BEYOND = 'More values exist beyond the 10,000 one list holds: narrow with contains.';
  it.each([
    [{ limit: 10000 }, 10000, undefined, BEYOND],
    [{ limit: 4000, offset: 8000 }, 2000, undefined, BEYOND],
    [{ limit: 4000, offset: 4000 }, 4000, 8000, more(8000)],
    [
      { limit: 4000, offset: 10000 },
      0,
      undefined,
      'Offset 10000 is past the 10000 values one list holds, and more exist beyond them: narrow with contains.',
    ],
  ])(
    'reports values past a list cut at 10,000 for %j',
    async (input, shown, nextOffset, notice) => {
      serve(tiedList(10000), 12);
      const result = await call(input);
      const out = structuredOf<VocabularyRun>(result);
      expect(out).toMatchObject({ shown, truncated: true, notice });
      expect(out.next_offset).toBe(nextOffset);
      expect(allTextOf(result)).toContain(notice);
    },
  );

  it('stays untruncated on the last page of a complete 10,000-value list', async () => {
    serve(tiedList(10000), 0);
    const out = structuredOf<VocabularyRun>(await call({ limit: 10000 }));
    expect(out).toMatchObject({ shown: 10000, truncated: false });
    expect(out).not.toHaveProperty('next_offset');
    expect(out).not.toHaveProperty('notice');
  });

  it.each([undefined, '', '  '])(
    'starts at the most common value for offset %j',
    async (offset) => {
      serve(tiedList(30));
      const out = structuredOf<VocabularyRun>(await call({ limit: 5, offset }));
      expect(out.values[0]?.value).toBe('value 00000');
      expect(out.next_offset).toBe(5);
    },
  );

  it('reads an offset sent as a string as the number it spells', async () => {
    serve(tiedList(30));
    const spelled = await call({ limit: 5, offset: ' 20 ' });
    const typed = await call({ limit: 5, offset: 20 });
    expect(structuredOf<VocabularyRun>(spelled)).toEqual(structuredOf<VocabularyRun>(typed));
    expect(spelled.content).toEqual(typed.content);
    expect(structuredOf<VocabularyRun>(spelled).values[0]?.value).toBe('value 00020');
  });
});

describe.each(['true', 'false'])('artic_lookup_vocabulary with AIC_CLAMP_LIMITS=%s', (mode) => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A fresh tool and service whose limit schema reads this clamp mode. */
  const load = async () => {
    vi.stubEnv('AIC_CLAMP_LIMITS', mode);
    vi.resetModules();
    const { lookupVocabulary: tool } = await import(
      '@/mcp-server/tools/definitions/lookup-vocabulary.tool.js'
    );
    const kit = await import('../fixtures/aic-tool-kit.js');
    const fetchFake = kit.installAicService(
      scriptedFetch(jsonResponder(aggregationEnvelope('v', tiedList(10000), 5))),
    );
    return { tool, fetchFake };
  };

  it('advertises offset with no maximum, and the 10,000 limit cap only in strict mode', async () => {
    const { tool } = await load();
    const properties = z.toJSONSchema(tool.input, { io: 'input' }).properties;
    expect(properties?.offset).toStrictEqual({
      type: 'integer',
      minimum: 0,
      default: 0,
      description: expect.any(String),
    });
    expect(properties?.limit).toStrictEqual({
      type: 'integer',
      minimum: 1,
      default: 25,
      description: expect.any(String),
      ...(mode === 'false' ? { maximum: 10000 } : {}),
    });
    expect(tool.input.safeParse({ vocabulary: 'subject', offset: 1e20 }).success).toBe(true);
  });

  it.each([
    [1000, 1000],
    [1001, 1001],
  ])('serves limit %i whole and continues at offset %i', async (limit, nextOffset) => {
    const { tool, fetchFake } = await load();
    const result = await runToolContract(tool, { vocabulary: 'subject', limit });
    const notice = `More values: call again with offset ${nextOffset}, or raise limit (up to 10,000).`;
    expect(structuredOf<VocabularyRun>(result)).toMatchObject({
      cap: limit,
      shown: limit,
      next_offset: nextOffset,
      truncated: true,
      notice,
    });
    expect(allTextOf(result)).toContain(notice);
    expect(bucketBody(fetchFake).aggs.v.terms.size).toBe(10000);
  });

  it('serves limit 10,000 at the cap, pointing past the list to contains', async () => {
    const { tool } = await load();
    const result = await runToolContract(tool, { vocabulary: 'subject', limit: 10000 });
    const notice = 'More values exist beyond the 10,000 one list holds: narrow with contains.';
    const out = structuredOf<VocabularyRun>(result);
    expect(out).toMatchObject({ cap: 10000, shown: 10000, truncated: true, notice });
    expect(out).not.toHaveProperty('next_offset');
    expect(allTextOf(result)).toContain(notice);
  });

  it(`handles limit 10,001: ${mode === 'true' ? 'clamped with a notice' : 'rejected'}`, async () => {
    const { tool, fetchFake } = await load();
    const result = await runToolContract(tool, { vocabulary: 'subject', limit: 10001 });
    if (mode === 'false') {
      expect(errorOf(result).data.reason).toBe('invalid_arguments');
      expect(fetchFake).not.toHaveBeenCalled();
      return;
    }
    const notice =
      'Applied limit 10000 to requested limit 10001. More values exist beyond the 10,000 one list holds: narrow with contains.';
    expect(structuredOf<VocabularyRun>(result)).toMatchObject({
      cap: 10000,
      shown: 10000,
      truncated: true,
      notice,
    });
    expect(allTextOf(result)).toContain(notice);
  });
});

describe('artic_lookup_vocabulary upstream failures', () => {
  it.each(UPSTREAM_FAILURES)(
    'maps $name',
    async ({ responder, options, code, reason, forbidden }) => {
      installAicService(scriptedFetch(responder), options);
      const result = await runToolContract(lookupVocabulary, { vocabulary: 'department' });
      const error = errorOf(result);
      expect(error.code).toBe(code);
      if (reason) {
        expect(error.data.reason).toBe(reason);
        expect(error.data.recovery?.hint).toBe(recoveryFor(lookupVocabulary, reason));
        expect(textOf(result)).toContain(`Recovery: ${recoveryFor(lookupVocabulary, reason)}`);
      }
      for (const leak of forbidden ?? []) {
        expect(JSON.stringify(result)).not.toContain(leak);
      }
    },
  );

  it('declares the three shared reasons in the contract', () => {
    expect(lookupVocabulary.errors?.map((e) => e.reason)).toEqual([
      'rate_limited',
      'request_blocked',
      'upstream_rejected_query',
    ]);
  });
});
