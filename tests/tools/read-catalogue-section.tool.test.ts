/**
 * @fileoverview Catalogue reader contracts at the shared fetch seam, including paging inside a part.
 * @module tests/tools/read-catalogue-section.tool.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it } from 'vitest';
import { readCatalogueSection } from '@/mcp-server/tools/definitions/read-catalogue-section.tool.js';
import { disposeAicService } from '@/services/aic/aic-service.js';
import { readCatalogueText } from '@/services/aic/catalogue-text.js';
import {
  hangingResponder,
  idsOf,
  jsonResponder,
  routedFetch,
  scriptedFetch,
  textResponder,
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
import { envelope, SECTION_LICENSE } from '../fixtures/aic-upstream.js';
import { markdownBlocks, markdownHtml, markdownText } from '../fixtures/markdown.js';

afterEach(disposeAicService);

const id = 36702616178;
const metadata = {
  source: 'catalogues',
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

it.each(['', '   '])('treats blank source %j as default catalogues', async (source) => {
  const fetch = serve('<section id="body">Text</section>');
  const result = await read({ source });
  expect(new URL(urlOfCall(fetch)).pathname).toBe('/api/v1/sections');
  expect(output(result).section.source).toBe('catalogues');
  expect(output(result).outline).toEqual([{ part: 'body', length: 4 }]);
});

it('rejects an unknown source before I/O', async () => {
  const fetch = serve('text');
  const result = await read({ source: 'blogs' });
  expect(errorOf(result).data.reason).toBe('invalid_arguments');
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['digital_publications', 'articles', 'press_releases'] as const)(
  'rejects part on %s before I/O with invalid_part',
  async (source) => {
    const fetch = serve('text');
    const result = await read({ source, part: 'body' });
    const error = errorOf(result);
    const recovery = recoveryFor(readCatalogueSection, 'invalid_part');
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_part', retryable: false, recovery: { hint: recovery } },
    });
    expect(error.message).toContain(source);
    expect(textOf(result)).toContain(recovery);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it('reads digital_publications copy, resolves publication_title, decodes &amp;, handles blank part, and caches across pages', async () => {
  const fetch = installAicService(
    routedFetch({
      '/api/v1/digital-publication-articles': jsonResponder(
        envelope(
          [
            {
              id: 38,
              title: 'Siting a Multiple: Robert Motherwell’s A la pintura (1968–72)',
              author_display: 'Jennifer R. Cohen',
              digital_publication_id: 38,
              web_url:
                'https://www.artic.edu/digital-publications/38/perspectives-on-place/38/siting',
              copy: ' First paragraph with https://example.test/?a=1&amp;b=2 and <section id="ignored">text</section> ',
            },
          ],
          { license: SECTION_LICENSE },
        ),
      ),
      '/api/v1/digital-publications': jsonResponder(
        envelope([{ id: 38, title: 'Perspectives on Place' }], { license: SECTION_LICENSE }),
      ),
    }),
  );

  const result = await run(readCatalogueSection, {
    source: 'digital_publications',
    id: 38,
    part: '  ',
    find: 'a=1&b=2',
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(new URL(urlOfCall(fetch, 0)).pathname).toBe('/api/v1/digital-publication-articles');
  expect(Object.fromEntries(new URL(urlOfCall(fetch, 0)).searchParams)).toEqual({
    ids: '38',
    fields: 'id,title,web_url,author_display,digital_publication_id,copy',
  });
  expect(new URL(urlOfCall(fetch, 1)).pathname).toBe('/api/v1/digital-publications');
  expect(idsOf(urlOfCall(fetch, 1))).toEqual([38]);

  const out = output(result);
  expect(out).toMatchObject({
    section: {
      source: 'digital_publications',
      id: 38,
      title: 'Siting a Multiple: Robert Motherwell’s A la pintura (1968–72)',
      author: 'Jennifer R. Cohen',
      publication_id: 38,
      publication_title: 'Perspectives on Place',
      web_url: 'https://www.artic.edu/digital-publications/38/perspectives-on-place/38/siting',
    },
    outline: [],
    text: 'First paragraph with https://example.test/?a=1&b=2 and text',
    offset: 0,
    total_length: 59,
    matches: [{ offset: 43, excerpt: 'raph with https://example.test/?a=1&b=2 and text' }],
    license_text: SECTION_LICENSE,
  });
  expect(out.source_citation).toContain('Digital publication articles');
  expect(out.source_citation).toContain('https://www.artic.edu/terms');
  expect(out.notice).toBeUndefined();
  const visible = markdownText(textOf(result));
  for (const value of [
    ...Object.values(out.section),
    out.text,
    SECTION_LICENSE,
    out.source_citation,
  ]) {
    expect(visible).toContain(String(value));
  }
  expect(textOf(result)).toContain('- **Source:** digital_publications');
  expect(textOf(result)).toContain('- **Author:** Jennifer R. Cohen');

  await run(readCatalogueSection, { source: 'digital_publications', id: 38, offset: 10, limit: 5 });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('reads digital_publications copy: null (id 48) with empty text, web_url, no-text notice, and offset/find support', async () => {
  const fetch = installAicService(
    routedFetch({
      '/api/v1/digital-publication-articles': jsonResponder(
        envelope(
          [
            {
              id: 48,
              title: 'About',
              web_url:
                'https://www.artic.edu/digital-publications/34/malangatana-mozambique-modern/content#about',
              copy: null,
              author_display: null,
              digital_publication_id: 34,
            },
          ],
          { license: SECTION_LICENSE },
        ),
      ),
      '/api/v1/digital-publications': jsonResponder(
        envelope([{ id: 34, title: 'Malangatana: Mozambique Modern' }], {
          license: SECTION_LICENSE,
        }),
      ),
    }),
  );

  const result = await run(readCatalogueSection, { source: 'digital_publications', id: 48 });
  expect(fetch).toHaveBeenCalledTimes(2);
  const out = output(result);
  expect(out).toMatchObject({
    section: {
      source: 'digital_publications',
      id: 48,
      title: 'About',
      publication_id: 34,
      publication_title: 'Malangatana: Mozambique Modern',
      web_url:
        'https://www.artic.edu/digital-publications/34/malangatana-mozambique-modern/content#about',
    },
    outline: [],
    text: '',
    offset: 0,
    total_length: 0,
  });
  expect(out).not.toHaveProperty('next_offset');
  expect(out).not.toHaveProperty('matches');
  assertNotice(result, 'API carries no text');
  expect(markdownText(textOf(result))).toContain(out.section.web_url!);

  const searched = await run(readCatalogueSection, {
    source: 'digital_publications',
    id: 48,
    offset: 10,
    find: 'Mozambique',
  });
  expect(output(searched)).toMatchObject({
    offset: 10,
    text: '',
    total_length: 0,
    matches: [],
  });
  expect(output(searched)).not.toHaveProperty('next_offset');
  assertNotice(searched, 'API carries no text');
});

it('degrades when /digital-publications fails on read (both copy and copy: null), rethrows cancellation, and skips when unlinked', async () => {
  installAicService(
    routedFetch({
      '/api/v1/digital-publication-articles': jsonResponder(
        envelope(
          [
            {
              id: 48,
              title: 'About',
              web_url:
                'https://www.artic.edu/digital-publications/34/malangatana-mozambique-modern/content#about',
              copy: null,
              author_display: null,
              digital_publication_id: 34,
            },
          ],
          { license: SECTION_LICENSE },
        ),
      ),
      '/api/v1/digital-publications': textResponder('down', 500, { 'content-type': 'text/plain' }),
    }),
  );

  const degraded = await run(readCatalogueSection, { source: 'digital_publications', id: 48 });
  const out = output(degraded);
  expect(out.section).not.toHaveProperty('publication_title');
  expect(textOf(degraded)).not.toContain('**Catalogue:**');
  expect(textOf(degraded)).not.toContain('(untitled)');
  assertNotice(degraded, 'Digital publication titles could not be loaded');
  assertNotice(degraded, 'artic_read_catalogue_section');
  assertNotice(degraded, 'API carries no text');

  const ctx = createMockContext({ errors: readCatalogueSection.errors });
  await readCatalogueSection.handler(
    readCatalogueSection.input.parse({ source: 'digital_publications', id: 48 }),
    ctx,
  );
  expect((ctx.log as MockContextLogger).calls.some((call) => call.level === 'warning')).toBe(true);

  const controller = new AbortController();
  const reason = new DOMException('cancel read secondary', 'AbortError');
  installAicService(
    routedFetch({
      '/api/v1/digital-publication-articles': jsonResponder(
        envelope([{ id: 38, title: 'Essay', copy: 'Body', digital_publication_id: 38 }], {
          license: SECTION_LICENSE,
        }),
      ),
      '/api/v1/digital-publications': (url, init) => {
        controller.abort(reason);
        return hangingResponder(url, init);
      },
    }),
  );
  const cancelled = await runToolContract(
    readCatalogueSection,
    { source: 'digital_publications', id: 38 },
    { context: { signal: controller.signal } },
  );
  expect(errorOf(cancelled).code).toBe(JsonRpcErrorCode.RequestCancelled);
  expect(textOf(cancelled)).toContain('cancel read secondary');

  const unlinkedFetch = installAicService(
    routedFetch({
      '/api/v1/digital-publication-articles': jsonResponder(
        envelope([{ id: 99, title: 'Standalone', copy: 'Text', digital_publication_id: null }], {
          license: SECTION_LICENSE,
        }),
      ),
      '/api/v1/digital-publications': () => {
        throw new Error('secondary should not run for null digital_publication_id');
      },
    }),
  );
  const unlinked = await run(readCatalogueSection, { source: 'digital_publications', id: 99 });
  expect(unlinkedFetch).toHaveBeenCalledTimes(1);
  expect(output(unlinked).text).toBe('Text');
});

it('reads articles with built web_url, strips title <i> and U+FEFF/U+200B, and pages past 20,000 code points', async () => {
  const longCopy = ` \ufeff${'a'.repeat(19_998)}🖌\u200b Needle ${'b'.repeat(2_756)} `;
  const fetch = installAicService(
    routedFetch({
      '/api/v1/articles': jsonResponder(
        envelope(
          [
            {
              id: 1000,
              title: 'Going Big for Chicago: Mary Cassatt’s Mural, <i>Modern Woman</i>',
              copy: longCopy,
            },
          ],
          { license: SECTION_LICENSE },
        ),
      ),
    }),
  );

  const page1 = await run(readCatalogueSection, { source: 'articles', id: 1000, find: 'needle' });
  const out1 = output(page1);
  expect(out1.section).toEqual({
    source: 'articles',
    id: 1000,
    title: 'Going Big for Chicago: Mary Cassatt’s Mural, Modern Woman',
    web_url: 'https://www.artic.edu/articles/1000',
  });
  expect(out1.outline).toEqual([]);
  expect(out1.total_length).toBe(22_763);
  expect(out1.offset).toBe(0);
  expect(out1.next_offset).toBe(20_000);
  expect([...out1.text]).toHaveLength(20_000);
  expect(out1.matches).toEqual([
    {
      offset: 20_000,
      excerpt: `${'a'.repeat(30)}🖌 Needle ${'b'.repeat(57)}`,
    },
  ]);
  expect(out1.source_citation).toContain('Museum articles');
  expect(textOf(page1)).not.toContain('**Catalogue:**');
  expect(textOf(page1)).not.toContain('(untitled)');
  assertNotice(page1, 'same id and source and continue at offset 20000');

  const page2 = await run(readCatalogueSection, {
    source: 'articles',
    id: 1000,
    offset: 20_000,
  });
  const out2 = output(page2);
  expect(out2.text.startsWith('Needle ')).toBe(true);
  expect(out2.next_offset).toBeUndefined();
  expect(out1.text + out2.text).toBe(`${'a'.repeat(19_998)}🖌 Needle ${'b'.repeat(2_756)}`);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('normalizes U+2028 line separators in press_releases copy with CommonMark round-trip parity', async () => {
  installAicService(
    routedFetch({
      '/api/v1/press-releases': jsonResponder(
        envelope(
          [
            {
              id: 228,
              title: 'Revoliutsiia! Demonstratsiia!',
              web_url: 'https://www.artic.edu/press/press-releases/228/revoliutsiia',
              copy: ' Shapiro Foundation.\u2028\u2028 Generous support\u2028 for photography. ',
            },
          ],
          { license: SECTION_LICENSE },
        ),
      ),
    }),
  );

  const result = await run(readCatalogueSection, {
    source: 'press_releases',
    id: 228,
    find: 'photography',
  });
  const out = output(result);
  expect(out.text).toBe('Shapiro Foundation.\n\nGenerous support\nfor photography.');
  expect(out.outline).toEqual([]);
  expect(out.matches).toEqual([
    {
      offset: 42,
      excerpt: 'undation.\n\nGenerous support\nfor photography.',
    },
  ]);
  expect(out.source_citation).toContain('Museum press releases');
  expect(markdownText(textOf(result))).toContain(out.text);
  expect(textOf(result)).not.toContain('\u2028');
  expect(textOf(result)).not.toContain('**Catalogue:**');
});

it('disambiguates identical id 18 across catalogues, articles, press_releases, and missing digital_publications', async () => {
  const fetch = installAicService(
    routedFetch({
      '/api/v1/sections': jsonResponder(
        envelope(
          [
            {
              id: 18,
              title: 'Foreword',
              publication_id: 2,
              publication_title: 'American Silver in the Art Institute of Chicago',
              web_url: 'https://publications.artic.edu/americansilver/reader/collection/section/3',
              content: '<section id="foreword">Silver foreword.</section>',
            },
          ],
          { license: SECTION_LICENSE },
        ),
      ),
      '/api/v1/articles': jsonResponder(
        envelope([{ id: 18, title: 'Your Move', copy: ' I enjoy playing chess. ' }], {
          license: SECTION_LICENSE,
        }),
      ),
      '/api/v1/press-releases': jsonResponder(
        envelope(
          [
            {
              id: 18,
              title: 'Press Releases from 1956',
              web_url: 'https://www.artic.edu/press/press-releases/18/press-releases-from-1956',
              copy: ' To obtain the full text of any news releases in this index. ',
            },
          ],
          { license: SECTION_LICENSE },
        ),
      ),
      '/api/v1/digital-publication-articles': jsonResponder(
        envelope([], { license: SECTION_LICENSE }),
      ),
    }),
  );

  const cat = output(await run(readCatalogueSection, { source: 'catalogues', id: 18 }));
  const art = output(await run(readCatalogueSection, { source: 'articles', id: 18 }));
  const pr = output(await run(readCatalogueSection, { source: 'press_releases', id: 18 }));
  const missing = await run(readCatalogueSection, { source: 'digital_publications', id: 18 });

  expect(cat.section).toMatchObject({ source: 'catalogues', id: 18, title: 'Foreword' });
  expect(cat.outline).toEqual([{ part: 'foreword', length: 16 }]);
  expect(art.section).toMatchObject({
    source: 'articles',
    id: 18,
    title: 'Your Move',
    web_url: 'https://www.artic.edu/articles/18',
  });
  expect(art.text).toBe('I enjoy playing chess.');
  expect(pr.section).toMatchObject({
    source: 'press_releases',
    id: 18,
    title: 'Press Releases from 1956',
  });
  expect(pr.text).toContain('news releases in this index');
  expect(errorOf(missing)).toMatchObject({
    code: JsonRpcErrorCode.NotFound,
    message: expect.stringContaining('digital_publications'),
    data: { reason: 'section_not_found', retryable: false },
  });
  expect(fetch).toHaveBeenCalledTimes(4);
});

it.each(['catalogues', 'digital_publications', 'articles', 'press_releases'] as const)(
  'names source %s in section_not_found',
  async (source) => {
    installAicService(scriptedFetch(jsonResponder(envelope([], { license: SECTION_LICENSE }))));
    const missing = await run(readCatalogueSection, { source, id: 999_999 });
    expect(errorOf(missing)).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining(source),
      data: { reason: 'section_not_found', retryable: false },
    });
  },
);

it.each(['digital_publications', 'articles', 'press_releases'] as const)(
  'fails ServiceUnavailable when %s omits copy or license_text',
  async (source) => {
    for (const body of [
      envelope([{ id: 18, title: 'Missing copy key' }], { license: SECTION_LICENSE }),
      { data: [{ id: 18, title: 'No info', copy: 'text' }] },
      envelope([{ id: 18, title: 'Blank license', copy: 'text' }], { license: ' ' }),
    ]) {
      installAicService(scriptedFetch(jsonResponder(body)));
      expect(errorOf(await run(readCatalogueSection, { source, id: 18 })).code).toBe(
        JsonRpcErrorCode.ServiceUnavailable,
      );
    }
  },
);

it('keeps empty-markup /sections id 40770830693 succeeding with total_length 0', async () => {
  installAicService(
    scriptedFetch(
      jsonResponder(
        envelope(
          [
            {
              id: 40770830693,
              title: 'About This Catalogue',
              publication_id: 141096,
              publication_title:
                'Gauguin Paintings, Sculpture, and Graphic Works at the Art Institute of Chicago',
              web_url: 'https://publications.artic.edu/gauguin/reader/gauguinart/section/144458',
              content: '<section id="figures"></section>',
            },
          ],
          { license: SECTION_LICENSE },
        ),
      ),
    ),
  );
  const result = await run(readCatalogueSection, { id: 40770830693 });
  expect(output(result)).toMatchObject({
    section: { source: 'catalogues', id: 40770830693 },
    outline: [{ part: 'figures', length: 0 }],
    text: '',
    total_length: 0,
  });
  assertNotice(result, 'section contains no readable text');
});

it('normalizes plain-text copy in linear time across worst-case line-break and opener shapes', {
  timeout: 0,
}, () => {
  const cpuMs = (work: () => void) => {
    const start = process.threadCpuUsage();
    work();
    const { user, system } = process.threadCpuUsage(start);
    return (user + system) / 1000;
  };
  const smallest = 5000;
  const largest = smallest * 64;
  const convert = (raw: string) =>
    readCatalogueText(raw, { offset: 0, limit: 20_000, parseParts: false });
  const shapes = [
    (size: number) => `${'§1 x'.repeat(Math.ceil(size / 4)).slice(0, size)}\ny`,
    (size: number) => '  \r\n'.repeat(Math.ceil(size / 4)).slice(0, size),
    (size: number) => '<section id="a'.repeat(Math.ceil(size / 14)).slice(0, size),
    (size: number) => '\ufeffa\u2028 '.repeat(Math.ceil(size / 4)).slice(0, size),
  ];
  for (const make of shapes) {
    const perCallMs = (size: number, text: string) => {
      const runs = largest / size;
      const sample = () =>
        cpuMs(() => {
          for (let run = 0; run < runs; run++) convert(text);
        });
      const ms = Math.min(...Array.from({ length: 5 }, sample));
      expect(ms, `${runs} × ${size} characters`).toBeLessThan(500);
      return ms / runs;
    };
    const base = make(smallest);
    convert(base);
    perCallMs(smallest, base);
    for (let size = smallest * 2; size < largest; size *= 2) {
      const text = make(size);
      convert(text);
      perCallMs(size, text);
    }
    const text = make(largest);
    convert(text);
    const growth = Math.min(
      ...Array.from({ length: 2 }, () => perCallMs(largest, text) / perCallMs(smallest, base)),
    );
    expect(growth).toBeLessThan(256);
  }
});
