/**
 * @fileoverview Catalogue search at the shared HTTP boundary and on both MCP surfaces.
 * @module tests/tools/search-catalogues.tool.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it } from 'vitest';
import { searchCatalogues } from '@/mcp-server/tools/definitions/search-catalogues.tool.js';
import { disposeAicService } from '@/services/aic/aic-service.js';
import {
  behindFirewall,
  jsonResponder,
  scriptedFetch,
  searchCallOf,
  urlOfCall,
} from '../fixtures/aic-service-kit.js';
import {
  errorOf,
  installAicService,
  recoveryFor,
  structuredOf,
  type ToolRun,
  textOf,
  UPSTREAM_FAILURES,
} from '../fixtures/aic-tool-kit.js';
import { SECTION_LICENSE, searchEnvelope } from '../fixtures/aic-upstream.js';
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
    { id: 2919255, title: 'Sources', publication_title: '' },
    { id: 2, title: '', publication_title: '' },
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
