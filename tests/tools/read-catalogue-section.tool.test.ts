/**
 * @fileoverview Catalogue reader contracts at the shared fetch seam, including paging inside a part.
 * @module tests/tools/read-catalogue-section.tool.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it } from 'vitest';
import { readCatalogueSection } from '@/mcp-server/tools/definitions/read-catalogue-section.tool.js';
import { disposeAicService } from '@/services/aic/aic-service.js';
import { jsonResponder, scriptedFetch, urlOfCall } from '../fixtures/aic-service-kit.js';
import {
  errorOf,
  installAicService,
  recoveryFor,
  structuredOf,
  type ToolRun,
  textOf,
  UPSTREAM_FAILURES,
} from '../fixtures/aic-tool-kit.js';
import { envelope, SECTION_LICENSE } from '../fixtures/aic-upstream.js';
import { markdownBlocks, markdownHtml, markdownText } from '../fixtures/markdown.js';

afterEach(disposeAicService);

const id = 36702616178;
const metadata = {
  id,
  title: 'The Beach',
  publication_id: 135466,
  publication_title: 'Monet',
  artwork_id: 14598,
  accession: '1933.439',
  web_url: 'https://publications.artic.edu/test/section/135467',
};
const run: (
  tool: Parameters<typeof runToolContract>[0],
  input: Record<string, unknown>,
) => Promise<ToolRun> = runToolContract;
const read = (input: Record<string, unknown> = {}) => run(readCatalogueSection, { id, ...input });
const output = (result: ToolRun) =>
  structuredOf<z.infer<typeof readCatalogueSection.output> & { notice?: string }>(result);
const serve = (content: string) =>
  installAicService(
    scriptedFetch(
      jsonResponder(envelope([{ ...metadata, content }], { license: SECTION_LICENSE })),
    ),
  );
const assertNotice = (result: ToolRun, snippet: string) => {
  expect(output(result).notice).toContain(snippet);
  expect(JSON.stringify(result.content)).toContain(snippet);
};

it('preserves outside text, part order, empty parts, markup boundaries and author/source notices', async () => {
  const fetch = serve(
    'Curatorial Entry: <section class="label" id="curatorial_entry2"><p>One</p>Two<br>Three</section>After<section epub:type="footnotes" id="notes">Note</section><section id="figures"></section>',
  );
  const result = await read({ id: String(id), part: '', find: ' ', limit: '', offset: ' ' });
  const text = 'Curatorial Entry:\n\nOne\n\nTwo\nThree\n\nAfter\n\nNote';
  const out = output(result);
  expect(out).toMatchObject({
    section: metadata,
    outline: [
      { part: 'curatorial_entry2', length: 14 },
      { part: 'notes', length: 4 },
      { part: 'figures', length: 0 },
    ],
    text,
    offset: 0,
    total_length: text.length,
    license_text: SECTION_LICENSE,
  });
  for (const key of ['part', 'next_offset', 'matches', 'notice'])
    expect(out).not.toHaveProperty(key);
  expect(out.source_citation).toContain('Art Institute of Chicago');
  expect(out.source_citation).toContain('author');
  const visible = markdownText(textOf(result));
  for (const field of [
    ...Object.values(metadata),
    text,
    'curatorial_entry2 · 14',
    'notes · 4',
    'figures · 0',
    SECTION_LICENSE,
    out.source_citation,
  ])
    expect(visible).toContain(String(field));
  const scoped = output(await read({ part: ' Curatorial Entry 2 ' }));
  expect(scoped).toMatchObject({
    part: 'curatorial_entry2',
    text: 'One\n\nTwo\nThree',
    total_length: 14,
  });
  const url = new URL(urlOfCall(fetch));
  expect(url.pathname).toBe('/api/v1/sections');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    ids: String(id),
    fields: 'id,title,web_url,publication_id,publication_title,artwork_id,accession,content',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('finds a phrase spanning the text page and beyond it exactly once per start with reusable Unicode offsets', async () => {
  const words = '🖌e\u0301 “Pínkish–beige” region’s “pinkish-beige”';
  serve(`Lead<section class="entry" id="technical_report">${words}</section>`);
  const find = '"PÍNKISH—BEIGE"';
  const result = await read({ part: ' Technical Report ', limit: '8', find });
  const out = output(result);
  expect(out.text).toBe('🖌e\u0301 “Pín');
  expect(out.next_offset).toBe(8);
  expect(out.matches).toEqual([
    { part: 'technical_report', offset: 4, excerpt: words },
    { part: 'technical_report', offset: 29, excerpt: words },
  ]);
  expect(markdownText(textOf(result))).toContain('Offset: 4 · technical_report');
  expect(markdownText(textOf(result))).toContain('Offset: 29 · technical_report');
  expect(markdownText(textOf(result))).toContain(words);
  expect(textOf(result)).toContain('**Next offset:** 8');
  assertNotice(result, 'continue at offset 8');
  const scoped = { part: 'technical_report' };
  expect(output(await read({ ...scoped, offset: '4', limit: 15 })).text).toBe('“Pínkish–beige”');
  expect(
    output(await read({ ...scoped, offset: 5, find })).matches?.map((hit) => hit.offset),
  ).toEqual([29]);
  const hits = output(await read({ find })).matches;
  expect(hits?.map((hit) => [hit.part, hit.offset])).toEqual([
    ['technical_report', 10],
    ['technical_report', 35],
  ]);
  expect(output(await read({ offset: 10, limit: 15 })).text).toBe('“Pínkish–beige”');
  expect(output(await read({ find: "region's" })).matches).toMatchObject([{ offset: 26 }]);
  expect(output(await read({ find: 'LeAd' })).matches).toEqual([
    { offset: 0, excerpt: `Lead\n\n${words}` },
  ]);
  const miss = await read({ ...scoped, find: 'lead' });
  expect(output(miss).matches).toEqual([]);
  expect(textOf(miss)).toContain('No matches from this offset.');
});

it('tracks nested and unclosed parts, quoted attributes and text that follows a nested part', async () => {
  serve(
    '<section data-id="x" class="label id=fake" id="outer">A<section id=middle>B<section id=inner>C</section>D</section>E',
  );
  const out = output(await read({ part: 'middle', find: 'c' }));
  expect(out).toMatchObject({
    text: 'B\n\nC\n\nD',
    outline: [
      { part: 'outer', length: 13 },
      { part: 'middle', length: 7 },
      { part: 'inner', length: 1 },
    ],
    matches: [{ part: 'inner', offset: 3 }],
  });
  expect(output(await read({ find: 'd' })).matches).toMatchObject([{ part: 'middle', offset: 9 }]);
  expect(output(await read({ find: 'e' })).matches).toMatchObject([{ part: 'outer', offset: 12 }]);
});

it('maps expansions and punctuation variants back to the source without duplicate offsets', async () => {
  serve('Straße «A» ẞ');
  expect(output(await read({ find: 'STRASSE "a"' })).matches).toEqual([
    { offset: 0, excerpt: 'Straße «A» ẞ' },
  ]);
  expect(output(await read({ find: 's' })).matches?.map((hit) => hit.offset)).toEqual([0, 4, 11]);
  expect(output(await read({ find: '\u0301' })).matches).toEqual([]);
});

it('renders unusual part names literally when the reader tells the caller which to use', async () => {
  serve('<section id="[new]">Name</section>');
  const invalid = await read({ part: 'missing' });
  expect(errorOf(invalid).message).toContain('[new]');
  expect(markdownText(textOf(invalid))).toContain('[new]');
});

it('reads more than 254,054 code points in one part exactly through the last page, including boundary spaces and newlines', async () => {
  const text = `${'x'.repeat(19_999)}🖌\n\nY${'z'.repeat(235_001)}`;
  const fetch = serve(`Head<section id="body">${text}</section>Tail`);
  const pages = [];
  let offset = 0;
  for (;;) {
    const result = await read({ part: 'body', offset });
    const out = output(result);
    pages.push(out.text);
    expect(out.total_length).toBe(255004);
    expect(out.offset).toBe(offset);
    expect(markdownBlocks(textOf(result))).toContainEqual({
      type: 'paragraph',
      containers: ['blockquote'],
      text: out.text,
    });
    if (out.next_offset === undefined) {
      expect(textOf(result)).not.toContain('Next offset:');
      break;
    }
    offset += 20_000;
    expect(out.next_offset).toBe(offset);
    expect(textOf(result)).toContain(`**Next offset:** ${offset}`);
  }
  expect(pages).toHaveLength(13);
  expect(pages.join('')).toBe(text);
  expect(output(await read({ part: 'body', limit: 300000 })).text).toBe(text);
  for (const cursor of [255004, 255005, 1e20]) {
    const result = await read({ part: 'body', offset: cursor, find: 'x' });
    expect(output(result)).toMatchObject({ offset: cursor, text: '', matches: [] });
    expect(output(result)).not.toHaveProperty('next_offset');
    assertNotice(result, 'lower offset');
  }
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('returns all overlapping hits for a common phrase without crossing the selected part boundary', async () => {
  serve(`<section id=body>${'a'.repeat(500)}</section>tail`);
  const result = await read({ part: 'body', find: 'aa', limit: 1 });
  const hits = output(result).matches;
  expect(hits).toHaveLength(499);
  expect(hits?.at(-1)).toEqual({ offset: 498, part: 'body', excerpt: 'a'.repeat(34) });
  expect(markdownText(textOf(result))).toContain('Offset: 498 · body');
});

it('keeps museum wording literal through CommonMark and resolves only permitted citation URLs', async () => {
  serve(
    '<section id="body">[x](javascript:bad)<br># Header<br>&lt;script&gt; <a href="javascript:bad">omit</a> <a href="/artists/1?x=1&amp;y=2">keep</a><!-- <section id="hidden"> --></section>',
  );
  const result = await read({ find: '[x]' });
  const text =
    '[x](javascript:bad)\n# Header\n<script> omit keep (https://www.artic.edu/artists/1?x=1&y=2)';
  expect(output(result)).toMatchObject({
    text,
    outline: [{ part: 'body', length: text.length }],
    matches: [
      { excerpt: '[x](javascript:bad)\n# Header\n<script> omit keep (https://www.art', offset: 0 },
    ],
  });
  expect(markdownText(textOf(result))).toContain(text);
  expect(markdownHtml(textOf(result))).not.toMatch(/<script>|<h1>Header|href="javascript:/);
});

it('counts and searches the same display text on both sides of a page boundary', async () => {
  serve('<section id="body">🎨\u200eA\u200bB&#x202c;C\u2060D\u200dE\u200cF\ufe0f</section>');
  const result = await read({ part: 'body', find: 'ABCD', limit: 2 });
  expect(output(result)).toMatchObject({
    outline: [{ part: 'body', length: 10 }],
    total_length: 10,
    text: '🎨A',
    next_offset: 2,
    matches: [{ offset: 1, excerpt: '🎨ABCD\u200dE\u200cF\ufe0f' }],
  });
  const next = await read({ part: 'body', offset: 2, limit: 1 });
  expect(output(next).text).toBe('B');
  expect(textOf(next)).toContain('> B\n');
  const passage = await read({ offset: 1, limit: 4 });
  expect(output(passage).text).toBe('ABCD');
  expect(markdownText(textOf(passage))).toContain('ABCD');
});

it('reports empty selections separately from unknown sections and invalid names', async () => {
  serve('<section id="figures"></section>');
  const empty = await read();
  expect(output(empty)).toMatchObject({
    text: '',
    total_length: 0,
    outline: [{ part: 'figures', length: 0 }],
  });
  expect(output(empty)).not.toHaveProperty('next_offset');
  assertNotice(empty, 'section contains no readable text');
  assertNotice(await read({ part: 'figures' }), 'part contains no readable text');
  serve('<section id=body>a</section><section id="figures"></section>');
  const invalid = await read({ part: 'fake' });
  expect(errorOf(invalid)).toMatchObject({
    code: JsonRpcErrorCode.ValidationError,
    message: expect.stringContaining('body, figures'),
    data: { reason: 'invalid_part', retryable: false },
  });
  expect(textOf(invalid)).toContain('body, figures');
  expect(textOf(invalid)).toContain(recoveryFor(readCatalogueSection, 'invalid_part'));
  serve('no named parts');
  expect(textOf(await read({ part: 'fake' }))).toContain('has no named parts');
  installAicService(scriptedFetch(jsonResponder(envelope([], { license: SECTION_LICENSE }))));
  const missing = await read();
  expect(errorOf(missing)).toMatchObject({
    code: JsonRpcErrorCode.NotFound,
    data: { reason: 'section_not_found', retryable: false },
  });
  expect(textOf(missing)).toContain(recoveryFor(readCatalogueSection, 'section_not_found'));
});

it.each([
  { id: 0 },
  { id: 'bad' },
  { offset: -1 },
  { limit: 0 },
  { limit: 1.2 },
  { part: [7] },
  { find: {} },
])('refuses %j before making a request', async (input) => {
  const fetch = serve('test');
  const result = await read(input);
  expect(errorOf(result).data.reason).toBe('invalid_arguments');
  expect(textOf(result)).toContain('artic_read_catalogue_section');
  expect(fetch).not.toHaveBeenCalled();
});

it('never classifies unreadable or unlicensed material as a missing or empty section', async () => {
  for (const body of [
    envelope([{ id }]),
    envelope([{ id, content: null }]),
    { data: [{ id, content: 'text' }] },
    envelope([{ id, content: 'text' }], { license: ' ' }),
  ]) {
    installAicService(scriptedFetch(jsonResponder(body)));
    expect(errorOf(await read()).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  }
});

it('forwards cancellation of a read to the shared HTTP request', async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | null | undefined;
  installAicService(
    scriptedFetch((_url, init) => {
      requestSignal = init.signal;
      controller.abort(new DOMException('cancel section read', 'AbortError'));
      return Response.json(envelope([{ id, content: 'cancelled' }]));
    }),
  );
  const result = await runToolContract(
    readCatalogueSection,
    { id },
    {
      context: { signal: controller.signal },
    },
  );
  expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
  expect(textOf(result)).toContain('cancel section read');
  expect(requestSignal?.aborted).toBe(true);
});

it.each(UPSTREAM_FAILURES)(
  'propagates $name through the reader contract',
  async ({ responder, options, code, reason, forbidden }) => {
    installAicService(scriptedFetch(responder), options);
    const result = await read();
    const error = errorOf(result);
    expect(error.code).toBe(code);
    if (reason) {
      const hint = recoveryFor(readCatalogueSection, reason);
      expect(error.data).toMatchObject({ reason, recovery: { hint } });
      expect(textOf(result)).toContain(hint);
    }
    for (const word of forbidden ?? []) expect(JSON.stringify(result)).not.toContain(word);
  },
);
