/**
 * @fileoverview Catalogue search at the shared HTTP boundary and on both MCP surfaces.
 * @module tests/tools/search-catalogues.tool.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it } from 'vitest';
import { searchCatalogues } from '@/mcp-server/tools/definitions/search-catalogues.tool.js';
import { SEARCH_PREFERENCE } from '@/services/aic/aic-client.js';
import { disposeAicService } from '@/services/aic/aic-service.js';
import {
  behindFirewall,
  hangingResponder,
  idsOf,
  jsonResponder,
  routedFetch,
  scriptedFetch,
  searchCallOf,
  textResponder,
  urlOfCall,
} from '../fixtures/aic-service-kit.js';
import {
  errorOf,
  HOSTILE_INLINE,
  installAicService,
  recoveryFor,
  structuredOf,
  type ToolRun,
  textOf,
  UPSTREAM_FAILURES,
} from '../fixtures/aic-tool-kit.js';
import { envelope, SECTION_LICENSE, searchEnvelope } from '../fixtures/aic-upstream.js';
import { markdownHtml, markdownText } from '../fixtures/markdown.js';

afterEach(disposeAicService);

const run: (
  tool: Parameters<typeof runToolContract>[0],
  input: Record<string, unknown>,
) => Promise<ToolRun> = runToolContract;
const search = (input: Record<string, unknown>) => run(searchCatalogues, input);
const serve = (rows: unknown[]) =>
  installAicService(
    scriptedFetch(jsonResponder(searchEnvelope(rows, rows.length, { license: SECTION_LICENSE }))),
  );
const output = (result: ToolRun) =>
  structuredOf<z.infer<typeof searchCatalogues.output> & { notice?: string }>(result);
const fields = 'id,title,web_url,publication_id,publication_title,artwork_id,accession';

it('ANDs the phrase and exact links, ranks without quotes, and returns only metadata with attribution', async () => {
  const fetch = serve([
    {
      id: 36702616178,
      title: '<em>Beach</em> &amp; Sand',
      web_url: 'https://publications.artic.edu/test/section/135467',
      artwork_id: 14598,
      publication_id: 135466,
      publication_title: 'Monet&nbsp;[title](javascript:x)',
      accession: '<b>1933.439</b>',
      content: 'never requested',
    },
  ]);
  const result = await search({
    query: '  "ground layer" pinkish ',
    artwork_id: '14598',
    publication_id: '135466',
    page: '',
    limit: ' ',
  });
  const out = output(result);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(new URL(urlOfCall(fetch)).pathname).toBe('/api/v1/sections/search');
  expect(searchCallOf(fetch).body).toEqual({
    fields,
    limit: 10,
    page: 1,
    preference: SEARCH_PREFERENCE,
    q: 'ground layer pinkish',
    query: {
      bool: {
        must: [
          {
            simple_query_string: {
              fields: ['title', 'content'],
              query: '"ground layer" pinkish',
              default_operator: 'and',
            },
          },
        ],
        filter: [{ term: { artwork_id: 14598 } }, { term: { publication_id: 135466 } }],
      },
    },
  });
  expect(out.sections).toEqual([
    {
      source: 'catalogues',
      id: 36702616178,
      title: 'Beach & Sand',
      web_url: 'https://publications.artic.edu/test/section/135467',
      artwork_id: 14598,
      publication_id: 135466,
      publication_title: 'Monet [title](javascript:x)',
      accession: '1933.439',
    },
  ]);
  expect(out.license_text).toBe(SECTION_LICENSE);
  expect(out.source_citation).toContain('Art Institute of Chicago');
  const text = markdownText(textOf(result));
  for (const value of [
    ...Object.values(out.sections[0] ?? {}),
    SECTION_LICENSE,
    out.source_citation,
  ]) {
    expect(text).toContain(String(value));
  }
  expect(markdownHtml(textOf(result))).not.toContain('href="javascript:');
  expect(text).not.toContain('never requested');
});

it.each([
  [{ artwork_id: 7, query: '  ' }, [{ term: { artwork_id: 7 } }]],
  [{ publication_id: 9 }, [{ term: { publication_id: 9 } }]],
  [
    { artwork_id: 7, publication_id: 9 },
    [{ term: { artwork_id: 7 } }, { term: { publication_id: 9 } }],
  ],
] as const)('accepts %j without a text condition', async (input, filter) => {
  const fetch = serve([]);
  const result = await search(input);
  expect(searchCallOf(fetch).body).toEqual({
    fields,
    limit: 10,
    page: 1,
    preference: SEARCH_PREFERENCE,
    query: { bool: { filter } },
  });
  const out = output(result);
  expect(out).toMatchObject({
    sections: [],
    totalCount: 0,
    shown: 0,
    truncated: false,
    has_more: false,
    cap: 10,
    license_text: SECTION_LICENSE,
  });
  expect(out.notice).toContain('No catalogue sections matched');
  expect(JSON.stringify(result.content)).toContain('No catalogue sections matched');
  expect(markdownText(textOf(result))).toContain(SECTION_LICENSE);
  expect(markdownText(textOf(result))).toContain(out.source_citation);
});

it('keeps essays without artwork identifiers, accession or usable URL and explains a scoped wildcard', async () => {
  const fetch = serve([
    { id: 2919255, artwork_id: null, accession: null, title: 'Sources', web_url: 'javascript:bad' },
    { id: 2 },
  ]);
  const result = await search({ query: '*', publication_id: 7 });
  expect(searchCallOf(fetch).body).toMatchObject({
    query: {
      bool: {
        must: [{ simple_query_string: { query: '*' } }],
        filter: [{ term: { publication_id: 7 } }],
      },
    },
  });
  expect(output(result).sections).toEqual([
    { source: 'catalogues', id: 2919255, title: 'Sources', publication_title: '' },
    { source: 'catalogues', id: 2, title: '', publication_title: '' },
  ]);
  expect(textOf(result)).not.toContain('javascript:bad');
  expect(textOf(result)).toContain('Sources (id 2919255)');
  expect(output(result).notice).toContain('id filters still apply');
  expect(JSON.stringify(result.content)).toContain('id filters still apply');
});

it('routes a wide text-only query through POST, preserving composed accents, stop words and operators', async () => {
  const fetch = installAicService(
    scriptedFetch(behindFirewall(jsonResponder(searchEnvelope([], 0)))),
  );
  const query = `the & e\u0301${'東'.repeat(190)}`;
  output(await search({ query }));
  const call = searchCallOf(fetch);
  expect(call.method).toBe('POST');
  const composed = query.normalize('NFC');
  expect(call.body).toEqual({
    fields,
    preference: SEARCH_PREFERENCE,
    q: composed,
    page: 1,
    limit: 10,
    query: {
      bool: {
        must: [
          {
            simple_query_string: {
              fields: ['title', 'content'],
              query: composed,
              default_operator: 'and',
            },
          },
        ],
      },
    },
  });
});

it.each([
  [{}, 'missing_criteria'],
  [{ query: ' ', artwork_id: '', publication_id: ' ' }, 'missing_criteria'],
  [{ query: '& +', artwork_id: 7 }, 'query_without_terms'],
  [{ query: 'x', page: 11, limit: 101 }, 'page_beyond_window'],
] as const)('explains %j before fetching', async (input, reason) => {
  const fetch = serve([]);
  const result = await search(input);
  const recovery = recoveryFor(searchCatalogues, reason);
  expect(errorOf(result)).toMatchObject({
    code: JsonRpcErrorCode.ValidationError,
    data: { reason, retryable: false, recovery: { hint: recovery } },
  });
  expect(markdownText(textOf(result))).toContain(recovery);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { query: 'x'.repeat(201) },
  { publication_id: -1 },
  { artwork_id: 1.5 },
  { page: 0, query: 'a' },
])('rejects %j before I/O', async (input) => {
  const fetch = serve([]);
  const result = await search(input);
  expect(errorOf(result).data.reason).toBe('invalid_arguments');
  expect(textOf(result)).toContain('artic_search_catalogues');
  expect(fetch).not.toHaveBeenCalled();
});

it('refuses a malformed or unlicensed result rather than returning incomplete records', async () => {
  for (const body of [
    { data: [], pagination: { total: 0 } },
    searchEnvelope([{ title: 'no id' }], 1),
    searchEnvelope([{ id: 2 }], 1, { license: ' ' }),
  ]) {
    installAicService(scriptedFetch(jsonResponder(body)));
    expect(errorOf(await search({ query: 'a' })).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  }
});

it('sends nothing on an already cancelled search', async () => {
  const fetch = serve([]);
  const signal = AbortSignal.abort(new DOMException('cancel catalogue search', 'AbortError'));
  const result = await runToolContract(
    searchCatalogues,
    { query: 'Monet' },
    { context: { signal } },
  );
  expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
  expect(textOf(result)).toContain('cancel catalogue search');
  expect(fetch).not.toHaveBeenCalled();
});

it.each(UPSTREAM_FAILURES)(
  'propagates $name through the search contract',
  async ({ responder, options, code, reason, forbidden }) => {
    installAicService(scriptedFetch(responder), options);
    const result = await search({ query: 'Stone' });
    const error = errorOf(result);
    expect(error.code).toBe(code);
    if (reason) {
      const hint = recoveryFor(searchCatalogues, reason);
      expect(error.data).toMatchObject({ reason, recovery: { hint } });
      expect(textOf(result)).toContain(hint);
    }
    for (const word of forbidden ?? []) expect(JSON.stringify(result)).not.toContain(word);
  },
);

it.each(['', '   '])('treats blank source %j as default catalogues', async (source) => {
  const fetch = serve([{ id: 18, title: 'Foreword', publication_title: 'American Silver' }]);
  const result = await search({ source, query: 'Foreword' });
  expect(new URL(urlOfCall(fetch)).pathname).toBe('/api/v1/sections/search');
  expect(output(result).sections).toEqual([
    { source: 'catalogues', id: 18, title: 'Foreword', publication_title: 'American Silver' },
  ]);
});

it('rejects an unknown source before I/O', async () => {
  const fetch = serve([]);
  const result = await search({ source: 'blogs', query: 'Monet' });
  expect(errorOf(result).data.reason).toBe('invalid_arguments');
  expect(fetch).not.toHaveBeenCalled();
});

it('searches digital_publications, resolves deduplicated publication titles, renders author, and caches the secondary lookup', async () => {
  const dpaRows = [
    {
      id: 7,
      title:
        '“Affinities: Malangatana, Surrealism, and Black Liberatory Politics” by Felicia Mings',
      web_url:
        'https://www.artic.edu/digital-publications/34/malangatana-mozambique-modern/7/affinities',
      author_display: null,
      digital_publication_id: 34,
    },
    {
      id: 6,
      title: '“Malangatana as Ethnographer?”',
      web_url:
        'https://www.artic.edu/digital-publications/34/malangatana-mozambique-modern/6/ethnographer',
      author_display: '  ',
      digital_publication_id: 34,
    },
    {
      id: 38,
      title: 'Siting a Multiple: Robert Motherwell’s <i>A la pintura</i>',
      web_url: 'https://www.artic.edu/digital-publications/38/perspectives-on-place/38/siting',
      author_display: 'Jennifer R. Cohen',
      digital_publication_id: 38,
    },
    {
      id: 39,
      title: 'A New Setting for Tiffany Glass',
      web_url: 'https://www.artic.edu/digital-publications/38/perspectives-on-place/39/tiffany',
      author_display:
        'Elizabeth McGoey, Diane Rousseau, Rachel Sabino, Ken Sutherland, and Andrew Talley',
      digital_publication_id: 999,
    },
  ];
  const fetch = installAicService(
    routedFetch({
      '/api/v1/digital-publication-articles/search': jsonResponder(
        searchEnvelope(dpaRows, 9, { license: SECTION_LICENSE }),
      ),
      '/api/v1/digital-publications': jsonResponder(
        envelope(
          [
            { id: 34, title: 'Malangatana: Mozambique Modern' },
            { id: 38, title: 'Perspectives on Place' },
          ],
          { license: SECTION_LICENSE },
        ),
      ),
    }),
  );

  const result = await search({ source: 'digital_publications', query: 'Malangatana' });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(new URL(urlOfCall(fetch, 0)).pathname).toBe('/api/v1/digital-publication-articles/search');
  expect(searchCallOf(fetch, 0).body).toEqual({
    fields: 'id,title,web_url,author_display,digital_publication_id',
    limit: 10,
    page: 1,
    preference: SEARCH_PREFERENCE,
    q: 'Malangatana',
    query: {
      bool: {
        must: [
          {
            simple_query_string: {
              fields: ['title', 'copy'],
              query: 'Malangatana',
              default_operator: 'and',
            },
          },
        ],
      },
    },
  });
  expect(new URL(urlOfCall(fetch, 1)).pathname).toBe('/api/v1/digital-publications');
  expect(idsOf(urlOfCall(fetch, 1))).toEqual([34, 38, 999]);
  expect(new URL(urlOfCall(fetch, 1)).searchParams.get('fields')).toBe('id,title');

  const out = output(result);
  expect(out.sections).toEqual([
    {
      source: 'digital_publications',
      id: 7,
      title:
        '“Affinities: Malangatana, Surrealism, and Black Liberatory Politics” by Felicia Mings',
      web_url:
        'https://www.artic.edu/digital-publications/34/malangatana-mozambique-modern/7/affinities',
      publication_id: 34,
      publication_title: 'Malangatana: Mozambique Modern',
    },
    {
      source: 'digital_publications',
      id: 6,
      title: '“Malangatana as Ethnographer?”',
      web_url:
        'https://www.artic.edu/digital-publications/34/malangatana-mozambique-modern/6/ethnographer',
      publication_id: 34,
      publication_title: 'Malangatana: Mozambique Modern',
    },
    {
      source: 'digital_publications',
      id: 38,
      title: 'Siting a Multiple: Robert Motherwell’s A la pintura',
      author: 'Jennifer R. Cohen',
      web_url: 'https://www.artic.edu/digital-publications/38/perspectives-on-place/38/siting',
      publication_id: 38,
      publication_title: 'Perspectives on Place',
    },
    {
      source: 'digital_publications',
      id: 39,
      title: 'A New Setting for Tiffany Glass',
      author: 'Elizabeth McGoey, Diane Rousseau, Rachel Sabino, Ken Sutherland, and Andrew Talley',
      web_url: 'https://www.artic.edu/digital-publications/38/perspectives-on-place/39/tiffany',
      publication_id: 999,
    },
  ]);
  expect(out.sections[3]).not.toHaveProperty('publication_title');
  expect(out.source_citation).toContain('Digital publication articles');
  expect(out.source_citation).toContain('https://www.artic.edu/terms');
  expect(out.notice).toBeUndefined();
  const visible = markdownText(textOf(result));
  for (const row of out.sections) {
    for (const value of Object.values(row)) expect(visible).toContain(String(value));
  }
  expect(textOf(result)).toContain('- **Source:** digital_publications');
  expect(textOf(result)).toContain('- **Author:** Jennifer R. Cohen');
  expect(textOf(result)).not.toContain('(untitled)');
  expect(visible).toContain(SECTION_LICENSE);
  expect(visible).toContain(out.source_citation);
});

it('maps publication_id to digital_publication_id and skips secondary lookup when no pub ids exist', async () => {
  const fetch = installAicService(
    routedFetch({
      '/api/v1/digital-publication-articles/search': (url) => {
        const body = JSON.parse(new URL(url).searchParams.get('params') ?? '{}') as {
          query?: { bool?: { filter?: unknown[] } };
        };
        const hasFilter = (body.query?.bool?.filter?.length ?? 0) > 0;
        return Response.json(
          searchEnvelope(
            hasFilter ? [{ id: 48, title: 'About', digital_publication_id: null }] : [],
            hasFilter ? 1 : 0,
            { license: SECTION_LICENSE },
          ),
        );
      },
      '/api/v1/digital-publications': () => {
        throw new Error('secondary lookup should not run');
      },
    }),
  );

  const byPub = await search({ source: 'digital_publications', publication_id: 34 });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(searchCallOf(fetch, 0).body).toEqual({
    fields: 'id,title,web_url,author_display,digital_publication_id',
    limit: 10,
    page: 1,
    preference: SEARCH_PREFERENCE,
    query: { bool: { filter: [{ term: { digital_publication_id: 34 } }] } },
  });
  expect(output(byPub).sections).toEqual([
    { source: 'digital_publications', id: 48, title: 'About' },
  ]);
  expect(textOf(byPub)).not.toContain('**Catalogue:**');

  const combined = await search({
    source: 'digital_publications',
    query: 'Malangatana',
    publication_id: 34,
  });
  expect(searchCallOf(fetch, 1).body).toMatchObject({
    q: 'Malangatana',
    query: {
      bool: {
        must: [{ simple_query_string: { fields: ['title', 'copy'], query: 'Malangatana' } }],
        filter: [{ term: { digital_publication_id: 34 } }],
      },
    },
  });
  expect(output(combined).sections).toHaveLength(1);

  const empty = await search({ source: 'digital_publications', query: 'nonexistent' });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(output(empty).sections).toEqual([]);
});

it.each([
  ['500 error', textResponder('boom', 500, { 'content-type': 'text/plain' })],
  ['429 rate limit', jsonResponder({}, 429, { 'retry-after': '0' })],
  ['403 refusal', textResponder('<html>blocked</html>', 403, { 'content-type': 'text/html' })],
])(
  'degrades gracefully when /digital-publications fails with %s, logging warning and adding retry notice',
  async (_label, secondary) => {
    installAicService(
      routedFetch({
        '/api/v1/digital-publication-articles/search': jsonResponder(
          searchEnvelope(
            [
              {
                id: 7,
                title: 'Affinities',
                web_url: 'https://www.artic.edu/digital-publications/34/affinities',
                author_display: 'Felicia Mings',
                digital_publication_id: 34,
              },
            ],
            1,
            { license: SECTION_LICENSE },
          ),
        ),
        '/api/v1/digital-publications': secondary,
      }),
    );

    const result = await search({ source: 'digital_publications', query: 'Malangatana' });
    const out = output(result);
    expect(out.sections).toEqual([
      {
        source: 'digital_publications',
        id: 7,
        title: 'Affinities',
        author: 'Felicia Mings',
        publication_id: 34,
        web_url: 'https://www.artic.edu/digital-publications/34/affinities',
      },
    ]);
    expect(out.sections[0]).not.toHaveProperty('publication_title');
    expect(out.notice).toContain('Digital publication titles could not be loaded');
    expect(out.notice).toContain('artic_search_catalogues');
    expect(JSON.stringify(result.content)).toContain(
      'Digital publication titles could not be loaded',
    );
    expect(textOf(result)).not.toContain('**Catalogue:**');
    expect(textOf(result)).not.toContain('(untitled)');

    const ctx = createMockContext({ errors: searchCatalogues.errors });
    await searchCatalogues.handler(
      searchCatalogues.input.parse({ source: 'digital_publications', query: 'Malangatana' }),
      ctx,
    );
    const log = ctx.log as MockContextLogger;
    expect(log.calls.some((call) => call.level === 'warning')).toBe(true);
  },
);

it('rethrows cancellation during /digital-publications secondary lookup instead of degrading', async () => {
  const controller = new AbortController();
  const reason = new DOMException('cancel pub titles', 'AbortError');
  installAicService(
    routedFetch({
      '/api/v1/digital-publication-articles/search': jsonResponder(
        searchEnvelope([{ id: 7, title: 'Affinities', digital_publication_id: 34 }], 1, {
          license: SECTION_LICENSE,
        }),
      ),
      '/api/v1/digital-publications': (url, init) => {
        controller.abort(reason);
        return hangingResponder(url, init);
      },
    }),
  );

  const result = await runToolContract(
    searchCatalogues,
    { source: 'digital_publications', query: 'Malangatana' },
    { context: { signal: controller.signal } },
  );
  expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
  expect(textOf(result)).toContain('cancel pub titles');
});

it('searches articles, constructs article web_url, strips title HTML, and omits publication_title', async () => {
  const fetch = installAicService(
    routedFetch({
      '/api/v1/articles/search': jsonResponder(
        searchEnvelope(
          [
            { id: 471, title: 'Acquiring Nighthawks' },
            { id: 1276, title: 'Going Big for Chicago: Mary Cassatt’s Mural, <i>Modern Woman</i>' },
          ],
          9,
          { license: SECTION_LICENSE },
        ),
      ),
    }),
  );

  const result = await search({ source: 'articles', query: 'Nighthawks' });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(searchCallOf(fetch).body).toEqual({
    fields: 'id,title',
    limit: 10,
    page: 1,
    preference: SEARCH_PREFERENCE,
    q: 'Nighthawks',
    query: {
      bool: {
        must: [
          {
            simple_query_string: {
              fields: ['title', 'copy'],
              query: 'Nighthawks',
              default_operator: 'and',
            },
          },
        ],
      },
    },
  });
  const out = output(result);
  expect(out.sections).toEqual([
    {
      source: 'articles',
      id: 471,
      title: 'Acquiring Nighthawks',
      web_url: 'https://www.artic.edu/articles/471',
    },
    {
      source: 'articles',
      id: 1276,
      title: 'Going Big for Chicago: Mary Cassatt’s Mural, Modern Woman',
      web_url: 'https://www.artic.edu/articles/1276',
    },
  ]);
  expect(out.source_citation).toContain('Museum articles');
  expect(out.source_citation).toContain('https://www.artic.edu/terms');
  const visible = markdownText(textOf(result));
  expect(visible).toContain('https://www.artic.edu/articles/471');
  expect(visible).toContain('Going Big for Chicago: Mary Cassatt’s Mural, Modern Woman');
  expect(textOf(result)).toContain('- **Source:** articles');
  expect(textOf(result)).not.toContain('**Catalogue:**');
  expect(textOf(result)).not.toContain('(untitled)');
});

it('searches press_releases, screens web_url, supports POST fallback and wildcard, and uses press_releases citation', async () => {
  const fetch = installAicService(
    routedFetch({
      '/api/v1/press-releases/search': behindFirewall(
        jsonResponder(
          searchEnvelope(
            [
              {
                id: 430,
                title: 'Art Institute of Chicago Returns Khmer Sculpture',
                web_url:
                  'https://www.artic.edu/press/press-releases/430/art-institute-of-chicago-returns-khmer-sculpture',
              },
              { id: 425, title: 'Restitution Notice', web_url: 'javascript:alert(1)' },
            ],
            2,
            { license: SECTION_LICENSE },
          ),
        ),
      ),
    }),
  );

  const result = await search({ source: 'press_releases', query: 'Khmer' });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(searchCallOf(fetch).body).toEqual({
    fields: 'id,title,web_url',
    limit: 10,
    page: 1,
    preference: SEARCH_PREFERENCE,
    q: 'Khmer',
    query: {
      bool: {
        must: [
          {
            simple_query_string: {
              fields: ['title', 'copy'],
              query: 'Khmer',
              default_operator: 'and',
            },
          },
        ],
      },
    },
  });
  const out = output(result);
  expect(out.sections).toEqual([
    {
      source: 'press_releases',
      id: 430,
      title: 'Art Institute of Chicago Returns Khmer Sculpture',
      web_url:
        'https://www.artic.edu/press/press-releases/430/art-institute-of-chicago-returns-khmer-sculpture',
    },
    { source: 'press_releases', id: 425, title: 'Restitution Notice' },
  ]);
  expect(out.source_citation).toContain('Museum press releases');
  expect(out.source_citation).toContain('https://www.artic.edu/terms');
  expect(textOf(result)).not.toContain('javascript:');
  expect(textOf(result)).not.toContain('**Catalogue:**');
  expect(textOf(result)).not.toContain('(untitled)');

  const wild = await search({ source: 'press_releases', query: '*' });
  expect(output(wild).notice).toContain('query * applies no text condition');

  const wide = '東'.repeat(190);
  await search({ source: 'press_releases', query: wide });
  expect(searchCallOf(fetch, 2).method).toBe('POST');
});

it.each([
  [{ source: 'digital_publications', artwork_id: 14598 }, ['artwork_id'], 'digital_publications'],
  [
    { source: 'digital_publications', artwork_id: 14598, query: 'Malangatana' },
    ['artwork_id'],
    'digital_publications',
  ],
  [{ source: 'articles', artwork_id: 14598 }, ['artwork_id'], 'articles'],
  [{ source: 'articles', publication_id: 34 }, ['publication_id'], 'articles'],
  [
    { source: 'articles', artwork_id: 14598, publication_id: 34 },
    ['artwork_id', 'publication_id'],
    'articles',
  ],
  [
    { source: 'press_releases', artwork_id: 14598, query: 'Khmer' },
    ['artwork_id'],
    'press_releases',
  ],
  [{ source: 'press_releases', publication_id: 34 }, ['publication_id'], 'press_releases'],
] as const)(
  'rejects unsupported filter %j before missing_criteria and before I/O',
  async (input, disallowed, source) => {
    const fetch = serve([]);
    const result = await search(input);
    const error = errorOf(result);
    const recovery = recoveryFor(searchCatalogues, 'unsupported_filter');
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'unsupported_filter', retryable: false, recovery: { hint: recovery } },
    });
    expect(error.message).toContain(source);
    for (const filter of disallowed) expect(error.message).toContain(filter);
    expect(markdownText(textOf(result))).toContain(recovery);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each([
  ['catalogues', ['query', 'artwork_id', 'publication_id']],
  ['digital_publications', ['query', 'publication_id']],
  ['articles', ['query']],
  ['press_releases', ['query']],
] as const)('enforces missing_criteria for %s before I/O', async (source, expectedFilters) => {
  const fetch = serve([]);
  const result = await search({ source });
  const error = errorOf(result);
  expect(error).toMatchObject({
    code: JsonRpcErrorCode.ValidationError,
    data: { reason: 'missing_criteria', retryable: false },
  });
  expect(error.message).toContain(source);
  for (const filter of expectedFilters) expect(error.message).toContain(filter);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['catalogues', ['digital_publications', 'articles', 'press_releases']],
  ['digital_publications', ['catalogues', 'articles', 'press_releases']],
  ['articles', ['catalogues', 'digital_publications', 'press_releases']],
  ['press_releases', ['catalogues', 'digital_publications', 'articles']],
] as const)('names the other three sources in zero-hit notice for %s', async (source, others) => {
  serve([]);
  const result = await search({ source, query: 'no-such-term' });
  const out = output(result);
  expect(out.sections).toEqual([]);
  for (const other of others) {
    expect(out.notice).toContain(other);
    expect(JSON.stringify(result.content)).toContain(other);
  }
});

it('escapes hostile author and title text in digital_publications format()', async () => {
  installAicService(
    routedFetch({
      '/api/v1/digital-publication-articles/search': jsonResponder(
        searchEnvelope(
          [
            {
              id: 38,
              title: HOSTILE_INLINE,
              author_display: `${HOSTILE_INLINE} &lt;script&gt; [x](javascript:bad)`,
            },
          ],
          1,
          { license: SECTION_LICENSE },
        ),
      ),
    }),
  );
  const result = await search({ source: 'digital_publications', query: 'x' });
  expect(markdownHtml(textOf(result))).not.toMatch(
    /<img|<script>|<h1>Injected|href="https:\/\/example|href="javascript:/,
  );
  expect(markdownText(textOf(result))).toContain(
    'Author: Bad [link](https://example.test) end # Injected heading tail <script> [x](javascript:bad)',
  );
});

it.each(['digital_publications', 'articles', 'press_releases'] as const)(
  'refuses unlicensed or malformed search envelopes on %s',
  async (source) => {
    for (const body of [
      { data: [], pagination: { total: 0 } },
      searchEnvelope([{ title: 'no id' }], 1, { license: SECTION_LICENSE }),
      searchEnvelope([{ id: 1 }], 1, { license: '  ' }),
    ]) {
      installAicService(scriptedFetch(jsonResponder(body)));
      expect(errorOf(await search({ source, query: 'a' })).code).toBe(
        JsonRpcErrorCode.ServiceUnavailable,
      );
    }
  },
);
