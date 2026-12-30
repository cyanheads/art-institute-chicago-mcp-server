/**
 * @fileoverview Tests for the `artic_get_artworks` tool driven through a real
 * `AicService` over a fake `fetch`: id and section normalization, the batch
 * request and its split under the firewall's GET limit, request-order
 * reassembly and missing ids, the 100-id cap,
 * related-media fan-out (cap, degradation, cancellation), publication sections
 * and text documents with their license on both surfaces, upstream failure
 * classes on the primary call, and `format()` safety.
 * @module tests/tools/get-artworks.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getArtworks } from '@/mcp-server/tools/definitions/get-artworks.tool.js';
import type { AicServiceOptions } from '@/services/aic/aic-client.js';
import { disposeAicService } from '@/services/aic/aic-service.js';
import { DESCRIPTION_ATTRIBUTION, PUBLICATION_CITATION } from '@/services/aic/artwork-records.js';
import {
  behindFirewall,
  GET_QUERY_LIMIT,
  hangingResponder,
  IMAGES,
  idSearchesOf,
  idsOfWidth,
  imageWidthsResponder,
  jsonResponder,
  networkErrorResponder,
  queryParam,
  queryStringBytes,
  type Responder,
  routedFetch,
  SECTIONS,
  SOUNDS,
  scriptedFetch,
  soundSearchOf,
  TEXTS,
  textResponder,
  urlOfCall,
} from '../fixtures/aic-service-kit.js';
import {
  asLines,
  errorOf,
  fieldOf,
  HOSTILE_INLINE,
  HOSTILE_INLINE_RENDERED,
  HOSTILE_INLINE_TEXT,
  hasNoUnsafeCharacters,
  installAicService,
  MULTI_LINE_VALUES,
  recoveryFor,
  structuredOf,
  textOf,
  UPSTREAM_FAILURES,
} from '../fixtures/aic-tool-kit.js';
import {
  ALT_IMAGE_ID,
  API_NOT_FOUND_BODY,
  ARTWORK_LICENSE,
  artworkRecord,
  EDGE_BLOCK_HTML,
  ES_BAD_REQUEST_TEXT,
  envelope,
  IIIF_URL,
  IMAGE_ID,
  imageUuid,
  inCopyrightArtworkRecord,
  NBSP,
  placeholderYearArtworkRecord,
  SECTION_LICENSE,
  searchEnvelope,
  sectionRecord,
  soundRecord,
  soundUuid,
  sparseArtworkRecord,
  textRecord,
  textUuid,
} from '../fixtures/aic-upstream.js';
import { bulletItem, markdownBlocks, markdownText } from '../fixtures/markdown.js';

interface GetRun {
  artworks: Record<string, unknown>[];
  deferred_ids: number[];
  description_attribution?: string;
  license_text: string;
  missing_ids: number[];
  notice?: string;
  publication_citation?: string;
  publication_license_text?: string;
}

type FetchFake = ReturnType<typeof routedFetch>;

const ARTWORKS = '/api/v1/artworks';

const DETAIL_FIELDS =
  'id,title,alt_titles,main_reference_number,fiscal_year,artist_display,artist_id,artist_ids,artist_titles,publishing_verification_level,date_display,date_start,date_end,date_qualifier_title,place_of_origin,medium_display,dimensions,inscriptions,credit_line,copyright_notice,edition,artwork_type_title,department_title,classification_title,style_title,style_titles,subject_titles,material_titles,technique_titles,theme_titles,is_public_domain,is_on_view,gallery_title,on_loan_display,image_id,alt_image_ids,thumbnail,sound_ids,section_ids,text_ids';

/** `HOSTILE_INLINE` rendered after the service's HTML-to-text step, which removes the tag and folds the CRLF to a space. */
const HOSTILE_CONVERTED_RENDERED =
  'Bad \\[link\\](https://example.test) end # Injected heading tail';

/** `HOSTILE_INLINE` in a one-line slot, which flattens the CRLF to a space. */
const HOSTILE_ONE_LINE_RENDERED =
  'Bad \\[link\\](https://example.test) \\<img src=x> end # Injected heading tail';

const DEGRADED_NOTICE =
  'The linked sound recordings could not be loaded; the artwork records themselves are complete. Call artic_get_artworks again to retry.';

afterEach(() => {
  disposeAicService();
  vi.useRealTimers();
});

/**
 * Installs a service routing `/artworks` to `artworks`, `/sounds/search` to
 * `sounds`, and `/images/search` to an answer sizing every alternate 3,000 px
 * wide. A call to an unrouted path fails the fetch, so tests also assert
 * `paths()` to prove which routes were hit.
 */
function serve(
  artworks: Responder | unknown[],
  sounds?: Responder | unknown[],
  options?: Partial<AicServiceOptions>,
): FetchFake {
  const asResponder = (value: Responder | unknown[]): Responder =>
    Array.isArray(value) ? jsonResponder(envelope(value)) : value;
  return installAicService(
    routedFetch({
      [ARTWORKS]: asResponder(artworks),
      ...(sounds ? { [SOUNDS]: asResponder(sounds) } : {}),
      [IMAGES]: imageWidthsResponder(() => 3000),
    }),
    options,
  );
}

const paths = (fetchFake: FetchFake) =>
  fetchFake.mock.calls.map(([url]) => new URL(url).pathname.replace('/api/v1', ''));

const callTo = (fetchFake: FetchFake, path: string) => {
  const index = fetchFake.mock.calls.findIndex(
    ([url]) => new URL(url).pathname === `/api/v1${path}`,
  );
  if (index < 0) throw new Error(`No call to ${path}`);
  return urlOfCall(fetchFake as never, index);
};

const get = (input: Record<string, unknown>) => runToolContract(getArtworks, input as never);

/**
 * Runs the handler itself for artwork 1. A run through the framework cannot show
 * a swallowed cancellation: it reports RequestCancelled for any aborted signal,
 * whatever the handler does.
 */
const handle = async (signal: AbortSignal) =>
  await getArtworks.handler(
    getArtworks.input.parse({ ids: [1] }),
    createMockContext({ errors: getArtworks.errors, signal }),
  );

const records = (ids: number[], overrides: Record<string, unknown> = {}) =>
  ids.map((id) => artworkRecord(id, overrides));

const withSounds = (id: number, count: number, from: number) =>
  artworkRecord(id, { sound_ids: Array.from({ length: count }, (_, i) => soundUuid(from + i)) });

const soundsFor = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => soundRecord(soundUuid(from + i)));

// --- ids ----------------------------------------------------------------------------------------

describe('artic_get_artworks ids', () => {
  it.each([
    ['an array of numbers', [101, 102, 103], '101,102,103'],
    ['a comma string with spaces', '101, 102,103', '101,102,103'],
    ['numeric strings in an array', ['101', 102, ' 103 '], '101,102,103'],
    ['an artic.edu page URL', 'https://www.artic.edu/artworks/27992', '27992'],
    [
      'an artic.edu page URL with a slug',
      'https://www.artic.edu/artworks/27992/a-sunday-on-la-grande-jatte',
      '27992',
    ],
    ['a URL with a query string, without www', 'http://artic.edu/artworks/27992?x=1', '27992'],
    [
      'URLs mixed with ids in a comma string',
      'https://www.artic.edu/artworks/5/slug, 6,https://www.artic.edu/artworks/7',
      '5,6,7',
    ],
    ['duplicates across forms', ['5', 5, 'https://www.artic.edu/artworks/5', 6], '5,6'],
    ['blank elements', '1,, ,2,', '1,2'],
  ])('reads %s', async (_name, ids, expected) => {
    const fetchFake = serve([], undefined);
    const result = await get({ ids });
    expect(result.isError).toBeUndefined();
    expect(queryParam(callTo(fetchFake, '/artworks'), 'ids')).toBe(expected);
  });

  it('keeps ids in the order given', async () => {
    const fetchFake = serve([]);
    await get({ ids: [9, 3, 7] });
    expect(queryParam(callTo(fetchFake, '/artworks'), 'ids')).toBe('9,3,7');
  });

  it.each([
    ['an empty array', []],
    ['an empty string', ''],
    ['only blanks', ' , ,'],
    ['a non-numeric string', 'abc'],
    ['a non-artwork artic.edu URL', 'https://www.artic.edu/exhibitions/5'],
    ['a lookalike host', 'https://www.artic.edu.evil.test/artworks/5'],
    ['zero', [0]],
    ['a negative id', [-4]],
    ['a fractional id', [1.5]],
    ['more than 1,000 supplied ids', Array.from({ length: 1001 }, (_, i) => i + 1)],
  ])('rejects %s without calling upstream', async (_name, ids) => {
    const fetchFake = serve([]);
    const error = errorOf(await get({ ids }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data.reason).toBe('invalid_arguments');
    expect(JSON.stringify(error.data.issues)).toContain('"ids"');
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('rejects a missing ids field', async () => {
    const fetchFake = serve([]);
    expect(errorOf(await get({})).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('attempts exactly 100 ids, deferring none', async () => {
    const ids = Array.from({ length: 100 }, (_, i) => i + 1);
    const fetchFake = serve([]);
    const out = structuredOf<GetRun>(await get({ ids }));
    expect(out).toMatchObject({ missing_ids: ids, deferred_ids: [] });
    expect(queryParam(callTo(fetchFake, '/artworks'), 'ids')).toBe(ids.join(','));
  });

  it.each([
    ['an array', Array.from({ length: 1001 }, (_, i) => i + 1)],
    ['a comma string', Array.from({ length: 1001 }, (_, i) => i + 1).join(',')],
  ])(
    'rejects a raw id list above the ceiling from %s with one bounded issue',
    async (_name, ids) => {
      serve([]);
      const error = errorOf(await get({ ids }));
      const issues = error.data.issues as { code: string; path: unknown[] }[];
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ code: 'custom', path: ['ids'] });
    },
  );
});

// --- sections and the request --------------------------------------------------------------------

describe('artic_get_artworks request', () => {
  it('requests the default sections, description and provenance', async () => {
    const fetchFake = serve([]);
    await get({ ids: [1] });
    expect(queryParam(callTo(fetchFake, '/artworks'), 'fields')).toBe(
      `${DETAIL_FIELDS},description,short_description,provenance_text`,
    );
  });

  it('adds section fields in canonical order whatever order they were named in', async () => {
    const fetchFake = serve([]);
    await get({
      ids: [1],
      sections: [
        'catalogue',
        'publication_history',
        'exhibition_history',
        'provenance',
        'description',
      ],
    });
    expect(queryParam(callTo(fetchFake, '/artworks'), 'fields')).toBe(
      `${DETAIL_FIELDS},description,short_description,provenance_text,exhibition_history,publication_history,catalogue_display`,
    );
  });

  it('requests no section text for an empty list', async () => {
    const fetchFake = serve([]);
    await get({ ids: [1], sections: [] });
    expect(queryParam(callTo(fetchFake, '/artworks'), 'fields')).toBe(DETAIL_FIELDS);
  });

  it.each(['', '   '])(
    'reads blank sections %j as unset, so the defaults apply',
    async (sections) => {
      const fetchFake = serve([]);
      await get({ ids: [1], sections });
      expect(queryParam(callTo(fetchFake, '/artworks'), 'fields')).toContain('provenance_text');
      expect(queryParam(callTo(fetchFake, '/artworks'), 'fields')).not.toContain(
        'exhibition_history',
      );
    },
  );

  it('reads sections from a comma string and drops duplicates', async () => {
    const fetchFake = serve([]);
    await get({ ids: [1], sections: ' catalogue, publication_history ,catalogue' });
    const fields = queryParam(callTo(fetchFake, '/artworks'), 'fields');
    expect(fields).toBe(`${DETAIL_FIELDS},publication_history,catalogue_display`);
  });

  it.each([
    ['an unknown section', { sections: ['bogus'] }],
    ['an unknown section in a comma string', { sections: 'description,bogus' }],
    ['a non-boolean include_related_media', { include_related_media: 'maybe' }],
  ])('rejects %s without calling upstream', async (_name, extra) => {
    const fetchFake = serve([]);
    expect(errorOf(await get({ ids: [1], ...extra })).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('cuts an over-long section list before validation, leaving a bounded issue count', async () => {
    serve([]);
    const sections = [
      'description',
      'provenance',
      'exhibition_history',
      'publication_history',
      'catalogue',
      ...Array.from({ length: 40 }, (_, i) => `bogus${i}`),
    ];
    const error = errorOf(await get({ ids: [1], sections }));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect((error.data.issues as unknown[]).length).toBeLessThanOrEqual(2);
  });
});

// --- results ---------------------------------------------------------------------------------------

describe('artic_get_artworks results', () => {
  it('pairs names by raw position, independent of display order or requested sections', async () => {
    const fetch = serve([
      {
        id: 1,
        artist_display: 'Designer then producer',
        artist_ids: [31577, 35850],
        artist_titles: ['Producer', 'Designer'],
        publishing_verification_level: 'Web Cataloged',
      },
      { id: 2, artist_ids: [null, 7], artist_titles: ['Unknown', 'A [maker]'] },
      { id: 3, artist_ids: [5], artist_titles: ['One', 'Another'] },
      { id: 4, artist_ids: [1, 2], artist_titles: ['First', '  '] },
      { id: 5, artist_ids: [], artist_titles: [] },
    ]);
    const result = await get({ ids: [1, 2, 3, 4, 5], sections: [] });
    const { artworks } = structuredOf<GetRun>(result);
    expect(artworks[0]).toMatchObject({
      artist_display: 'Designer then producer',
      artist_ids: [31577, 35850],
      artist_names: ['Producer', 'Designer'],
      publishing_level: 'Web Cataloged',
    });
    expect(artworks[1]).toMatchObject({ artist_ids: [7], artist_names: ['A [maker]'] });
    expect(artworks[1]).not.toHaveProperty('publishing_level');
    for (const row of artworks.slice(2)) expect(row).not.toHaveProperty('artist_names');
    const rendered = markdownText(textOf(result));
    expect(rendered).toContain('31577 (Producer), 35850 (Designer)');
    expect(rendered).toContain('7 (A [maker])');
    expect(rendered).toContain('Artist ids: 1, 2');
    expect(rendered).toContain('Publishing level: Web Cataloged');
    expect(paths(fetch)).toEqual(['/artworks']);
  });

  it.each(['\n', '\r\n', '\r', '\u0085', '\u2028', '\u2029'])(
    'keeps a credit ending in digits after %j inside the artwork list item',
    async (breakText) => {
      const name = `Studio${breakText}1`;
      serve([{ id: 1, artist_ids: [11, 22], artist_titles: ['First', name] }]);
      const result = await get({ ids: [1] });
      expect(structuredOf<GetRun>(result).artworks[0]?.artist_names).toEqual(['First', name]);
      expect(markdownText(textOf(result))).toContain('Artist ids: 11 (First), 22 (Studio\n1)');
    },
  );

  it('returns the all-missing zero-result page as a result with a pointer to search', async () => {
    const fetchFake = serve([]);
    const out = structuredOf<GetRun>(await get({ ids: [11, 12] }));
    expect(out).toEqual({
      artworks: [],
      missing_ids: [11, 12],
      deferred_ids: [],
      license_text: ARTWORK_LICENSE,
      notice: 'None of the attempted ids exist. Find ids with artic_search_artworks.',
    });
    expect(paths(fetchFake)).toEqual(['/artworks']);
  });

  it('returns the under-cap page with every record and no notice', async () => {
    serve(records([1, 2, 3]));
    const out = structuredOf<GetRun>(await get({ ids: [1, 2, 3], include_related_media: false }));
    expect(out.artworks.map((artwork) => artwork.id)).toEqual([1, 2, 3]);
    expect(out).toMatchObject({ missing_ids: [], deferred_ids: [] });
    expect(out).not.toHaveProperty('notice');
  });

  it('reassembles records in request order when upstream answers in another order', async () => {
    serve([artworkRecord(3), artworkRecord(1), artworkRecord(2)]);
    const out = structuredOf<GetRun>(await get({ ids: [1, 2, 3] }));
    expect(out.artworks.map((artwork) => artwork.id)).toEqual([1, 2, 3]);
  });

  it('lists missing ids in request order and names them in the notice', async () => {
    serve([artworkRecord(2), artworkRecord(1)]);
    const one = structuredOf<GetRun>(await get({ ids: [1, 9, 2] }));
    expect(one.missing_ids).toEqual([9]);
    expect(one.artworks.map((artwork) => artwork.id)).toEqual([1, 2]);
    expect(one.notice).toBe('No artwork exists for id 9; find ids with artic_search_artworks.');

    serve([artworkRecord(2)]);
    const two = structuredOf<GetRun>(await get({ ids: [9, 2, 8] }));
    expect(two.missing_ids).toEqual([9, 8]);
    expect(two.notice).toContain('id 9, 8');
  });

  it('ignores records the caller did not ask for', async () => {
    serve([artworkRecord(1), artworkRecord(99)]);
    const out = structuredOf<GetRun>(await get({ ids: [1] }));
    expect(out.artworks.map((artwork) => artwork.id)).toEqual([1]);
    expect(out.missing_ids).toEqual([]);
  });

  it('normalizes a full record, constructing URLs and dropping empty strings', async () => {
    serve([
      artworkRecord(7, {
        alt_titles: ['Alternate One', '', '<em>Alternate Two</em>'],
        alt_image_ids: [ALT_IMAGE_ID],
        artist_ids: [900, 901],
        date_qualifier_title: '',
        dimensions: '10 x 10 cm',
        style_titles: ['Impressionism', 'Post-Impressionism'],
        technique_titles: ['glazing'],
        theme_titles: ['nature'],
      }),
    ]);
    const [record] = structuredOf<GetRun>(
      await get({ ids: [7], include_related_media: false }),
    ).artworks;
    expect(record).toMatchObject({
      id: 7,
      title: 'Synthetic Work 7',
      alt_titles: ['Alternate One', 'Alternate Two'],
      main_reference_number: '7.1900',
      artist_ids: [900, 901],
      classification: 'oil on canvas',
      style: 'Impressionism',
      styles: ['Impressionism', 'Post-Impressionism'],
      subjects: ['landscape'],
      materials: ['oil paint'],
      techniques: ['glazing'],
      themes: ['nature'],
      credit_line: 'Gift of a synthetic donor',
      manifest_url: 'https://api.artic.edu/api/v1/artworks/7/manifest.json',
      web_url: 'https://www.artic.edu/artworks/7',
      alt_images: [
        {
          url: `${IIIF_URL}/${ALT_IMAGE_ID}/full/843,/0/default.jpg`,
          iiif_info_url: `${IIIF_URL}/${ALT_IMAGE_ID}/info.json`,
        },
      ],
      image: {
        rights: 'public_domain',
        url_large: `${IIIF_URL}/${IMAGE_ID}/full/1686,/0/default.jpg`,
      },
    });
    expect(record).not.toHaveProperty('date_qualifier');
    expect(record).not.toHaveProperty('related_media');
    expect(JSON.stringify(record)).not.toMatch(/lqip|base64/);
  });

  it('gives an in-copyright record the display image only and no manifest', async () => {
    serve([inCopyrightArtworkRecord(8)]);
    const [record] = structuredOf<GetRun>(await get({ ids: [8] })).artworks;
    expect(record).toMatchObject({
      gallery: 'Gallery 240',
      copyright_notice: '(c) Synthetic estate',
      image: { rights: 'in_copyright' },
    });
    expect(record).not.toHaveProperty('manifest_url');
    expect(record?.image).not.toHaveProperty('url_large');
  });

  it.each([
    [
      'public domain: the large URL on both surfaces',
      true,
      ` · large ${IIIF_URL}/${ALT_IMAGE_ID}/full/1686,/0/default.jpg`,
    ],
    ['in copyright: the display URL only', false, ''],
  ])(
    'returns an alternates-only work without image and with alt_images, %s',
    async (_name, isPublicDomain, large) => {
      serve([
        artworkRecord(70207, {
          is_public_domain: isPublicDomain,
          image_id: null,
          thumbnail: null,
          alt_image_ids: [ALT_IMAGE_ID],
        }),
      ]);
      const result = await get({ ids: [70207], sections: [], include_related_media: false });
      const [record] = structuredOf<GetRun>(result).artworks;
      expect(record).not.toHaveProperty('image');
      expect(record?.alt_images).toEqual([
        {
          url: `${IIIF_URL}/${ALT_IMAGE_ID}/full/843,/0/default.jpg`,
          ...(isPublicDomain && {
            url_large: `${IIIF_URL}/${ALT_IMAGE_ID}/full/1686,/0/default.jpg`,
          }),
          iiif_info_url: `${IIIF_URL}/${ALT_IMAGE_ID}/info.json`,
        },
      ]);
      const text = textOf(result);
      expect(text).not.toContain('**Image (');
      expect(markdownText(text)).toContain(
        `Alternate image 1: display ${IIIF_URL}/${ALT_IMAGE_ID}/full/843,/0/default.jpg${large} · IIIF info ${IIIF_URL}/${ALT_IMAGE_ID}/info.json`,
      );
      if (!isPublicDomain) expect(text).not.toContain('1686');
    },
  );

  // The museum's IIIF server refuses a size above the source and redirects some 1686 px requests.
  describe('image URLs sized by the source width', () => {
    const at = (id: string, width: number) => `${IIIF_URL}/${id}/full/${width},/0/default.jpg`;
    const widths = new Map([
      [imageUuid(1), 545],
      [imageUuid(2), 1200],
      [imageUuid(3), 16_657],
    ]);
    const serveSized = (images: Responder) =>
      installAicService(
        routedFetch({
          [ARTWORKS]: jsonResponder(
            envelope([
              artworkRecord(4, {
                thumbnail: { width: 557, height: 768 },
                alt_image_ids: [imageUuid(1), imageUuid(2)],
              }),
              artworkRecord(28560, { alt_image_ids: [imageUuid(3)] }),
            ]),
          ),
          [IMAGES]: images,
        }),
      );

    it('requests the narrower source width and keeps url_large to sources 1686 px or wider, on both surfaces', async () => {
      const fetchFake = serveSized(imageWidthsResponder((id) => widths.get(id)));
      const result = await get({ ids: [4, 28560], sections: [], include_related_media: false });
      const [narrow, wide] = structuredOf<GetRun>(result).artworks;
      expect(paths(fetchFake)).toEqual(['/artworks', '/images/search']);
      expect(narrow?.image).toMatchObject({ url: at(IMAGE_ID, 557), width: 557 });
      expect(narrow?.image).not.toHaveProperty('url_large');
      expect(narrow?.alt_images).toEqual([
        { url: at(imageUuid(1), 545), iiif_info_url: `${IIIF_URL}/${imageUuid(1)}/info.json` },
        { url: at(imageUuid(2), 843), iiif_info_url: `${IIIF_URL}/${imageUuid(2)}/info.json` },
      ]);
      expect(wide?.image).toMatchObject({ url: at(IMAGE_ID, 843), url_large: at(IMAGE_ID, 1686) });
      expect(wide?.alt_images).toEqual([
        {
          url: at(imageUuid(3), 843),
          url_large: at(imageUuid(3), 1686),
          iiif_info_url: `${IIIF_URL}/${imageUuid(3)}/info.json`,
        },
      ]);
      expect(structuredOf<GetRun>(result)).not.toHaveProperty('notice');
      const text = markdownText(textOf(result));
      expect(text).toContain(`display ${at(IMAGE_ID, 557)} · IIIF info`);
      expect(text).toContain(`Alternate image 1: display ${at(imageUuid(1), 545)} · IIIF info`);
      expect(text).toContain(`Alternate image 2: display ${at(imageUuid(2), 843)} · IIIF info`);
      expect(text).toContain(
        `Alternate image 1: display ${at(imageUuid(3), 843)} · large ${at(imageUuid(3), 1686)}`,
      );
      expect(text).not.toContain(at(imageUuid(2), 1686));
    });

    it('keeps the 843 px alternate URLs and says which artworks when the widths cannot load', async () => {
      serveSized(jsonResponder({}, 500));
      const result = await get({ ids: [4, 28560], sections: [], include_related_media: false });
      const out = structuredOf<GetRun>(result);
      expect(fieldOf<{ url_large?: string }[]>(out.artworks[0], 'alt_images')).toEqual([
        expect.objectContaining({ url: at(imageUuid(1), 843), url_large: at(imageUuid(1), 1686) }),
        expect.objectContaining({ url: at(imageUuid(2), 843), url_large: at(imageUuid(2), 1686) }),
      ]);
      expect(fieldOf<{ url: string }>(out.artworks[0], 'image').url).toBe(at(IMAGE_ID, 557));
      const notice =
        'The alternate image widths could not be loaded for artworks 4, 28560; the url of each of their alternate images requests 843 px, which the museum refuses for a source narrower than that. Call artic_get_artworks again to retry.';
      expect(out.notice).toBe(notice);
      expect(
        result.content.some((block) => block.type === 'text' && block.text.includes(notice)),
      ).toBe(true);
    });
  });

  it('survives a record that carries nothing but an id', async () => {
    serve([sparseArtworkRecord(5)]);
    const result = await get({ ids: [5] });
    const [record] = structuredOf<GetRun>(result).artworks;
    expect(record).toEqual({
      id: 5,
      title: '',
      main_reference_number: '',
      artist_ids: [],
      styles: [],
      subjects: [],
      materials: [],
      techniques: [],
      themes: [],
      is_public_domain: false,
      is_on_view: false,
      web_url: 'https://www.artic.edu/artworks/5',
    });
    const text = textOf(result);
    expect(text).toContain('## (untitled) (id 5)');
    expect(text).toContain('**Reference number:** not recorded');
    expect(text).not.toContain('Acquisition fiscal year');
    expect(text).not.toMatch(/undefined|null|NaN/);
  });

  it('carries the acquisition fiscal year and prints the reference number once per record', async () => {
    serve([
      artworkRecord(111628, { main_reference_number: '1942.51', fiscal_year: 1942 }),
      artworkRecord(286335, { main_reference_number: '2026.12', fiscal_year: 2027 }),
      artworkRecord(20684, { main_reference_number: '1964.336', fiscal_year: null }),
    ]);
    const result = await get({ ids: [111628, 286335, 20684], include_related_media: false });
    const [nighthawks, recent, unrecorded] = structuredOf<GetRun>(result).artworks;
    expect(nighthawks).toMatchObject({
      main_reference_number: '1942.51',
      acquisition_fiscal_year: 1942,
    });
    expect(recent).toMatchObject({
      main_reference_number: '2026.12',
      acquisition_fiscal_year: 2027,
    });
    expect(unrecorded).toMatchObject({ main_reference_number: '1964.336' });
    expect(unrecorded).not.toHaveProperty('acquisition_fiscal_year');
    const text = textOf(result);
    expect(text.match(/\*\*Reference number:\*\*/g)).toHaveLength(3);
    expect(text).toContain('- **Reference number:** 1942.51 · **Acquisition fiscal year:** 1942\n');
    expect(text).toContain('- **Reference number:** 2026.12 · **Acquisition fiscal year:** 2027\n');
    expect(text).toContain('- **Reference number:** 1964.336\n');
  });

  it('prints dimensions once per record and omits the line when unrecorded', async () => {
    serve([
      artworkRecord(61616, {
        dimensions: '15.5 × 24.3 cm (6 1/8 × 9 9/16 in.); Framed: 25.4 × 35.6 cm (10 × 14 in.)',
      }),
      artworkRecord(105203, { dimensions: MULTI_LINE_VALUES.dimensions }),
      artworkRecord(146989, { dimensions: null }),
    ]);
    const result = await get({ ids: [61616, 105203, 146989], include_related_media: false });
    const [sketch, triptych, unrecorded] = structuredOf<GetRun>(result).artworks;
    expect(sketch?.dimensions).toBe(
      '15.5 × 24.3 cm (6 1/8 × 9 9/16 in.); Framed: 25.4 × 35.6 cm (10 × 14 in.)',
    );
    expect(triptych?.dimensions).toBe(MULTI_LINE_VALUES.dimensions);
    expect(unrecorded).not.toHaveProperty('dimensions');
    const text = textOf(result);
    expect(text.match(/\*\*Dimensions:\*\*/g)).toHaveLength(2);
    expect(text).toContain(
      '- **Dimensions:** 15.5 × 24.3 cm (6 1/8 × 9 9/16 in.); Framed: 25.4 × 35.6 cm (10 × 14 in.)\n',
    );
    expect(markdownBlocks(text)).toContainEqual(
      bulletItem(`Dimensions: ${asLines(MULTI_LINE_VALUES.dimensions)}`),
    );
  });

  it('omits placeholder years but keeps the display date', async () => {
    serve([placeholderYearArtworkRecord(6)]);
    const [record] = structuredOf<GetRun>(await get({ ids: [6] })).artworks;
    expect(record).toMatchObject({ date_display: 'Dates unknown' });
    expect(record).not.toHaveProperty('date_start');
    expect(record).not.toHaveProperty('date_end');
  });

  it('converts HTML text sections to plain text and attributes description text', async () => {
    serve([
      artworkRecord(1, {
        description: '<p>First &amp; foremost.</p><p>Second<br>line.</p>',
        short_description: '<em>Short</em> take.',
        catalogue_display: '<p>Catalogue &quot;entry&quot;</p>',
        provenance_text: 'Owner A\n\nOwner B',
      }),
    ]);
    const out = structuredOf<GetRun>(
      await get({ ids: [1], sections: ['description', 'provenance', 'catalogue'] }),
    );
    expect(out.artworks[0]).toMatchObject({
      description: 'First & foremost.\n\nSecond\nline.',
      short_description: 'Short take.',
      catalogue: 'Catalogue "entry"',
      provenance: 'Owner A\n\nOwner B',
    });
    expect(out.description_attribution).toBe(DESCRIPTION_ATTRIBUTION);
  });

  it('keeps plain history paragraphs whole and histories opt-in', async () => {
    const fetchFake = serve((url) => {
      const fields = queryParam(url, 'fields')?.split(',') ?? [];
      const raw = artworkRecord(1, {
        exhibition_history: 'Show A\n\nShow B',
        publication_history: 'Book A\n\nBook B',
      });
      return Response.json(
        envelope([Object.fromEntries(Object.entries(raw).filter(([key]) => fields.includes(key)))]),
      );
    });
    const result = await get({
      ids: [1],
      sections: ['exhibition_history', 'publication_history'],
      include_related_media: false,
    });
    expect(structuredOf<GetRun>(result).artworks[0]).toMatchObject({
      exhibition_history: 'Show A\n\nShow B',
      publication_history: 'Book A\n\nBook B',
    });
    expect(textOf(result)).toContain('> Show A\n>\n> Show B');
    const defaultResult = await get({ ids: [1], include_related_media: false });
    expect(structuredOf<GetRun>(defaultResult).artworks[0]).not.toHaveProperty(
      'exhibition_history',
    );
    expect(structuredOf<GetRun>(defaultResult).artworks[0]).not.toHaveProperty(
      'publication_history',
    );
    expect(queryParam(urlOfCall(fetchFake, 1), 'fields')).not.toContain('exhibition_history');
  });

  it('normalizes requested histories, entity case and tables on both surfaces', async () => {
    serve([
      artworkRecord(1, {
        description: '<p>&Eacute;cole &Aacute;ngel &Oslash;</p>',
        catalogue_display:
          '<table><tr><th>Year</th><th>Owner</th></tr><tr><td>1890</td><td>Durand-Ruel</td></tr></table>',
        exhibition_history:
          '<p>Show <em>A</em>.</p><p>Read <a href="https://x.test/?a=1&amp;b=2"><strong>source</strong></a>.</p>',
        publication_history: 'Book A\n\nBook B &lt;b&gt; <a href="javascript:alert(1)">bad</a>',
      }),
    ]);
    const result = await get({
      ids: [1],
      sections: ['description', 'catalogue', 'exhibition_history', 'publication_history'],
      include_related_media: false,
    });
    expect(structuredOf<GetRun>(result).artworks[0]).toMatchObject({
      description: 'École Ángel Ø',
      catalogue: 'Year Owner\n1890 Durand-Ruel',
      exhibition_history: 'Show A.\n\nRead source (https://x.test/?a=1&b=2).',
      publication_history: 'Book A\n\nBook B <b> bad',
    });
    const text = textOf(result);
    expect(text).toContain('> École Ángel Ø');
    expect(text).toContain('> Year Owner\n> 1890 Durand-Ruel');
    expect(text).toContain('> Show A.\n>\n> Read source (https://x.test/?a=1&b=2).');
    expect(text).toContain('> Book A\n>\n> Book B \\<b> bad');
    expect(text).not.toContain('javascript:');
  });

  it('omits unsafe citation destinations on both normalized history surfaces', async () => {
    serve([
      artworkRecord(1, {
        exhibition_history: '<a href="https://x.test/&#x202e;path">Show</a>',
        publication_history: '<a href="https://x.test/&#1;path">Book</a>',
      }),
    ]);
    const result = await get({
      ids: [1],
      sections: ['exhibition_history', 'publication_history'],
      include_related_media: false,
    });
    expect(structuredOf<GetRun>(result).artworks[0]).toMatchObject({
      exhibition_history: 'Show',
      publication_history: 'Book',
    });
    expect(textOf(result)).toContain('> Show');
    expect(textOf(result)).toContain('> Book');
    expect(JSON.stringify(result)).not.toContain('x.test');
  });

  it('keeps an angle-bracket URL in a history as a citation on both surfaces', async () => {
    serve([
      artworkRecord(25332, {
        publication_history:
          'Book A.\n\nGothic Ivories Project, The Courtauld Institute of Arts <http://gothicivories.courtauld.ac.uk/>',
      }),
    ]);
    const result = await get({
      ids: [25332],
      sections: ['publication_history'],
      include_related_media: false,
    });
    const cited =
      'Gothic Ivories Project, The Courtauld Institute of Arts (http://gothicivories.courtauld.ac.uk/)';
    expect(structuredOf<GetRun>(result).artworks[0]?.publication_history).toBe(
      `Book A.\n\n${cited}`,
    );
    expect(textOf(result)).toContain(`### Publication history\n> Book A.\n>\n> ${cited}`);
  });

  it('converts provenance, on_loan, and inscriptions markup on both surfaces', async () => {
    serve([
      artworkRecord(83905, {
        provenance_text:
          'Ivan Albright, from 1941 to 1955; partially exchanged for <a href="https://www.artic.edu/artworks/9535"><em>Heavy the Oar to Him Who Is Tired, Heavy the Coat, Heavy the Sea</em></a> (then 1949.961, now 1959.12), and sold to the Art Institute of Chicago, 1955.',
      }),
      artworkRecord(137125, {
        on_loan_display:
          "<p>On loan to Musée d'art moderne de la ville de Paris in Paris for <i>Kerry James Marshall</i></p>",
      }),
      artworkRecord(93802, {
        inscriptions: 'Signed lower right: Ivan Albright\n<p>\nDated lower left: 1974',
      }),
      artworkRecord(1, { inscriptions: 'Signed lower right\nDated 1974' }),
    ]);
    const result = await get({
      ids: [83905, 137125, 93802, 1],
      sections: ['provenance'],
      include_related_media: false,
    });
    const provenance =
      'Ivan Albright, from 1941 to 1955; partially exchanged for Heavy the Oar to Him Who Is Tired, Heavy the Coat, Heavy the Sea (https://www.artic.edu/artworks/9535) (then 1949.961, now 1959.12), and sold to the Art Institute of Chicago, 1955.';
    const onLoan =
      "On loan to Musée d'art moderne de la ville de Paris in Paris for Kerry James Marshall";
    const [albright, marshall, dated, untagged] = structuredOf<GetRun>(result).artworks;
    expect(albright?.provenance).toBe(provenance);
    expect(marshall?.on_loan).toBe(onLoan);
    expect(dated?.inscriptions).toBe('Signed lower right: Ivan Albright\n\nDated lower left: 1974');
    expect(untagged?.inscriptions).toBe('Signed lower right\nDated 1974');
    const text = textOf(result);
    expect(text).toContain(`### Provenance\n> ${provenance}`);
    expect(text).toContain(`- **On loan:** ${onLoan}`);
    expect(text).toContain(
      '### Inscriptions\n> Signed lower right: Ivan Albright\n>\n> Dated lower left: 1974',
    );
    expect(text).toContain('### Inscriptions\n> Signed lower right\n> Dated 1974');
    expect(text).not.toMatch(/<\/?(?:a|em|i|p)\b/);
  });

  it('attributes a record that carries only a short description', async () => {
    serve([artworkRecord(1, { short_description: 'Only short.' })]);
    const out = structuredOf<GetRun>(await get({ ids: [1] }));
    expect(out.description_attribution).toBe(DESCRIPTION_ATTRIBUTION);
  });

  it('carries no attribution when no record has description text', async () => {
    serve([artworkRecord(1, { provenance_text: 'Owner A' })]);
    const result = await get({ ids: [1], sections: ['provenance'] });
    expect(structuredOf<GetRun>(result)).not.toHaveProperty('description_attribution');
    expect(textOf(result)).not.toContain('Description attribution');
  });
});

describe('artic_get_artworks 100-id cap', () => {
  const big = (id: number, chars: number) =>
    artworkRecord(id, { provenance_text: 'p'.repeat(chars) });
  const range = (count: number, from = 1) => Array.from({ length: count }, (_, i) => from + i);
  const UNATTEMPTED =
    'The first 100 ids were attempted; call artic_get_artworks again with deferred_ids for the rest.';
  const ALL_SECTIONS = [
    'description',
    'provenance',
    'exhibition_history',
    'publication_history',
    'catalogue',
  ];

  it('returns 100 found records with every section and their media whole, in request order', async () => {
    const ids = range(100, 100_001);
    const text = (char: string) => char.repeat(2_000);
    const fetchFake = serve(
      [...ids].reverse().map((id, i) =>
        artworkRecord(id, {
          description: `<p>${text('d')}</p>`,
          short_description: text('s'),
          provenance_text: text('p'),
          exhibition_history: text('e'),
          publication_history: text('u'),
          catalogue_display: `<p>${text('c')}</p>`,
          sound_ids: [soundUuid(i + 1)],
        }),
      ),
      soundsFor(1, 100),
    );
    const result = await get({
      ids,
      sections: [
        'description',
        'provenance',
        'exhibition_history',
        'publication_history',
        'catalogue',
      ],
    });
    const out = structuredOf<GetRun>(result);
    expect(out.artworks.map((artwork) => artwork.id)).toEqual(ids);
    expect(
      out.artworks.every((artwork) => fieldOf<string>(artwork, 'provenance').length === 2_000),
    ).toBe(true);
    expect(
      out.artworks.every((artwork) => fieldOf<unknown[]>(artwork, 'related_media').length === 1),
    ).toBe(true);
    expect(out).toMatchObject({ missing_ids: [], deferred_ids: [] });
    expect(out).not.toHaveProperty('notice');
    expect(queryParam(callTo(fetchFake, '/artworks'), 'ids')).toBe(ids.join(','));
    const text100 = textOf(result);
    expect(text100).toContain('# Artworks (100 records)');
    expect(text100).toContain('**Deferred ids:** none');
    for (const id of ids) expect(text100).toContain(`(id ${id})`);
  });

  it('defers ids past the 100th in request order and says how to continue', async () => {
    const fetchFake = serve(records(range(100)));
    const result = await get({
      ids: [...range(100), 250, 101],
      include_related_media: false,
    });
    const out = structuredOf<GetRun>(result);
    expect(out.artworks).toHaveLength(100);
    expect(out.deferred_ids).toEqual([250, 101]);
    expect(out.missing_ids).toEqual([]);
    expect(out.notice).toBe(UNATTEMPTED);
    expect(queryParam(callTo(fetchFake, '/artworks'), 'ids')).toBe(range(100).join(','));
    expect(textOf(result)).toContain('**Deferred ids:** 250, 101');
  });

  it('returns a very large record whole beside the others', async () => {
    serve([big(1, 250_000), big(2, 10), big(3, 10)]);
    const out = structuredOf<GetRun>(
      await get({ ids: [1, 2, 3], sections: ['provenance'], include_related_media: false }),
    );
    expect(out.artworks.map((artwork) => artwork.id)).toEqual([1, 2, 3]);
    expect(fieldOf<string>(out.artworks[0], 'provenance')).toHaveLength(250_000);
    expect(out.deferred_ids).toEqual([]);
    expect(out).not.toHaveProperty('notice');
  });

  it('attempts 100 eleven-digit ids with every section in requests the firewall passes, all missing on both surfaces', async () => {
    const ids = idsOfWidth(11);
    const notice = 'None of the attempted ids exist. Find ids with artic_search_artworks.';
    const fetchFake = serve(behindFirewall(jsonResponder(envelope([]))));
    const result = await get({ ids, sections: ALL_SECTIONS });
    const out = structuredOf<GetRun>(result);
    expect(out).toMatchObject({ artworks: [], missing_ids: ids, deferred_ids: [], notice });
    expect(textOf(result)).toContain(`**Missing ids:** ${ids.join(', ')}`);
    expect(
      result.content.some((block) => block.type === 'text' && block.text.includes(notice)),
    ).toBe(true);
    expect(paths(fetchFake)).toEqual(['/artworks', '/artworks']);
    for (const [url] of fetchFake.mock.calls) {
      expect(queryStringBytes(url)).toBeLessThanOrEqual(GET_QUERY_LIMIT);
    }
  });

  it('sends 100 six-digit ids with every section as the one request it always was', async () => {
    const ids = idsOfWidth(6);
    const fetchFake = serve([]);
    await get({ ids, sections: ALL_SECTIONS });
    const fields = `${DETAIL_FIELDS},description,short_description,provenance_text,exhibition_history,publication_history,catalogue_display`;
    expect(paths(fetchFake)).toEqual(['/artworks']);
    expect(urlOfCall(fetchFake)).toBe(
      `https://api.artic.edu/api/v1/artworks?ids=${ids.join('%2C')}&fields=${fields}`,
    );
  });

  it('joins the missing-id and unattempted-id notices', async () => {
    serve(records(range(99)));
    const out = structuredOf<GetRun>(
      await get({ ids: [...range(99), 400, 401], include_related_media: false }),
    );
    expect(out.missing_ids).toEqual([400]);
    expect(out.deferred_ids).toEqual([401]);
    expect(out.notice).toBe(
      `No artwork exists for id 400; find ids with artic_search_artworks. ${UNATTEMPTED}`,
    );
  });
});

// --- related media -------------------------------------------------------------------------------------

describe('artic_get_artworks related media', () => {
  it('loads the union of sound ids once, in record order, and attaches each record its own', async () => {
    const [u1, u2, u3] = [soundUuid(1), soundUuid(2), soundUuid(3)] as [string, string, string];
    const fetchFake = serve(
      [
        artworkRecord(1, { sound_ids: [u1, u2] }),
        artworkRecord(2, { sound_ids: [u2, u3] }),
        artworkRecord(3),
      ],
      [
        soundRecord(u3),
        soundRecord(u1, { title: '<em>First</em> stop' }),
        soundRecord(u2, { type: undefined }),
      ],
    );
    const out = structuredOf<GetRun>(await get({ ids: [1, 2, 3] }));
    expect(paths(fetchFake)).toEqual(['/artworks', '/sounds/search']);
    expect(soundSearchOf(fetchFake)).toEqual({
      ids: [u1, u2, u3],
      fields: 'id,title,type,content',
    });
    const [first, second, third] = out.artworks;
    expect(first?.related_media).toEqual([
      { id: u1, title: 'First stop', url: `https://www.artic.edu/assets/${u1}`, type: 'sound' },
      {
        id: u2,
        title: `Synthetic stop ${u2.slice(-4)}`,
        url: `https://www.artic.edu/assets/${u2}`,
      },
    ]);
    expect(fieldOf<{ id: string }[]>(second, 'related_media').map((media) => media.id)).toEqual([
      u2,
      u3,
    ]);
    expect(third).not.toHaveProperty('related_media');
    expect(out).not.toHaveProperty('notice');
  });

  it('makes no second call when no record links media', async () => {
    const fetchFake = serve(records([1, 2]));
    await get({ ids: [1, 2] });
    expect(paths(fetchFake)).toEqual(['/artworks']);
  });

  it('makes no second call and attaches nothing when related media is declined', async () => {
    const fetchFake = serve([withSounds(1, 2, 1)]);
    const out = structuredOf<GetRun>(await get({ ids: [1], include_related_media: false }));
    expect(paths(fetchFake)).toEqual(['/artworks']);
    expect(out.artworks[0]).not.toHaveProperty('related_media');
  });

  it('reads include_related_media sent as a string as the boolean it spells', async () => {
    const declinedFetch = serve([withSounds(1, 2, 1)]);
    const declined = await get({ ids: '1', include_related_media: 'false' });
    expect(paths(declinedFetch)).toEqual(['/artworks']);
    expect(structuredOf<GetRun>(declined).artworks[0]).not.toHaveProperty('related_media');
    expect(textOf(declined)).not.toContain(soundUuid(1));

    const loadedFetch = serve([withSounds(1, 2, 1)], soundsFor(1, 2));
    const loaded = await get({ ids: '1', include_related_media: ' true ' });
    expect(paths(loadedFetch)).toEqual(['/artworks', '/sounds/search']);
    expect(structuredOf<GetRun>(loaded).artworks[0]?.related_media).toHaveLength(2);
    expect(textOf(loaded)).toContain(soundUuid(1));
  });

  it('does not load media for ids that were missing', async () => {
    const fetchFake = serve([withSounds(1, 1, 1)]);
    await get({ ids: [1, 2] });
    expect(soundSearchOf(fetchFake).ids).toEqual([soundUuid(1)]);
  });

  it('caps the load at 100 ids across records and names the record left short', async () => {
    const fetchFake = serve(
      [withSounds(1, 50, 1), withSounds(2, 50, 51), withSounds(3, 4, 101)],
      soundsFor(1, 104),
    );
    const result = await get({ ids: [1, 2, 3] });
    const out = structuredOf<GetRun>(result);
    const requested = soundSearchOf(fetchFake).ids;
    expect(requested).toHaveLength(100);
    expect(requested[99]).toBe(soundUuid(100));
    expect(fieldOf<unknown[]>(out.artworks[0], 'related_media').length).toBe(50);
    expect(fieldOf<unknown[]>(out.artworks[1], 'related_media').length).toBe(50);
    expect(out.artworks[2]).not.toHaveProperty('related_media');
    const capped =
      'Linked sound recordings are capped at 100 per call; artwork 3 is missing some or all of them. Call artic_get_artworks with fewer ids to load them.';
    expect(out.notice).toBe(capped);
    expect(
      result.content.some((block) => block.type === 'text' && block.text.includes(capped)),
    ).toBe(true);
  });

  it('keeps the loaded part of a record that straddles the cap', async () => {
    serve([withSounds(1, 60, 1), withSounds(2, 60, 61)], soundsFor(1, 120));
    const out = structuredOf<GetRun>(await get({ ids: [1, 2] }));
    expect(fieldOf<unknown[]>(out.artworks[0], 'related_media').length).toBe(60);
    expect(fieldOf<unknown[]>(out.artworks[1], 'related_media').length).toBe(40);
    expect(out.notice).toContain('artwork 2 is missing some or all');
  });

  it('does not cap exactly 100 ids', async () => {
    serve([withSounds(1, 100, 1)], soundsFor(1, 100));
    const out = structuredOf<GetRun>(await get({ ids: [1] }));
    expect(fieldOf<unknown[]>(out.artworks[0], 'related_media').length).toBe(100);
    expect(out).not.toHaveProperty('notice');
  });

  it.each([
    ['429 rate limit', jsonResponder({}, 429)],
    ['403 edge block', textResponder(EDGE_BLOCK_HTML, 403, { 'content-type': 'text/html' })],
    ['400 text body', textResponder(ES_BAD_REQUEST_TEXT, 400)],
    ['404 API error body', jsonResponder(API_NOT_FOUND_BODY, 404)],
    ['500 server error', textResponder('boom', 500, { 'content-type': 'text/plain' })],
    ['200 with a non-JSON body', textResponder('<html>maintenance</html>', 200)],
    ['200 JSON without the data envelope', jsonResponder({ unexpected: true })],
    ['network failure', networkErrorResponder()],
  ])(
    'degrades on a %s from the sounds call, keeping complete records and saying how to retry',
    async (_name, responder) => {
      serve([withSounds(1, 2, 1), artworkRecord(2)], responder);
      const result = await get({ ids: [1, 2] });
      const out = structuredOf<GetRun>(result);
      expect(out.artworks.map((artwork) => artwork.id)).toEqual([1, 2]);
      for (const artwork of out.artworks) expect(artwork).not.toHaveProperty('related_media');
      expect(out.notice).toBe(DEGRADED_NOTICE);
      expect(JSON.stringify(result)).not.toContain('artic-test-index');
    },
  );

  it('degrades on a sounds call that outlasts the retry deadline', async () => {
    serve([withSounds(1, 1, 1)], hangingResponder, { retry: { baseDelayMs: 0, deadlineMs: 50 } });
    const out = structuredOf<GetRun>(await get({ ids: [1] }));
    expect(out.artworks).toHaveLength(1);
    expect(out.notice).toBe(DEGRADED_NOTICE);
  });

  it('puts the degradation fragment after the other notice fragments', async () => {
    serve([withSounds(1, 1, 1)], jsonResponder({}, 500));
    const out = structuredOf<GetRun>(await get({ ids: [1, 9] }));
    expect(out.notice).toBe(
      `No artwork exists for id 9; find ids with artic_search_artworks. ${DEGRADED_NOTICE}`,
    );
  });

  it('logs the degraded failure at warning level', async () => {
    serve([withSounds(1, 1, 1)], jsonResponder({}, 500));
    const ctx = createMockContext({ errors: getArtworks.errors });
    const output = await getArtworks.handler(getArtworks.input.parse({ ids: '1' }), ctx);
    expect(output.artworks).toHaveLength(1);
    const log = ctx.log as MockContextLogger;
    expect(log.calls.some((call) => call.level === 'warning')).toBe(true);
  });

  it('rethrows a cancellation during the sounds call instead of degrading', async () => {
    const controller = new AbortController();
    const reason = new DOMException('cancelled by caller', 'AbortError');
    const fetchFake = serve([withSounds(1, 1, 1)], (url, init) => {
      controller.abort(reason);
      return hangingResponder(url, init);
    });
    await expect(handle(controller.signal)).rejects.toBe(reason);
    expect(paths(fetchFake)).toEqual(['/artworks', '/sounds/search']);
  });
});

// --- publication sections and text documents -----------------------------------------------------------------

describe('artic_get_artworks publication sections and text documents', () => {
  it('directs readers to API ids and explains the original catalogue addresses', () => {
    expect(getArtworks.description).toContain('artic_read_catalogue_section');
    expect(z.toJSONSchema(getArtworks.output)).toMatchObject({
      properties: {
        artworks: {
          items: {
            properties: {
              publication_sections: {
                description: expect.stringMatching(/migration/i),
                items: {
                  properties: {
                    id: { description: expect.stringContaining('artic_read_catalogue_section') },
                    web_url: { description: expect.stringMatching(/notice.*republished/i) },
                  },
                },
              },
            },
          },
        },
      },
    });
  });

  const range = (count: number, from = 1) => Array.from({ length: count }, (_, i) => from + i);

  /** Installs a service routing each linked kind given; a kind left out fails if it is requested. */
  function serveLinked(
    artworks: unknown[],
    kinds: {
      sections?: Responder | unknown[];
      sounds?: Responder | unknown[];
      texts?: Responder | unknown[];
    },
  ): FetchFake {
    const route = (
      path: string,
      value: Responder | unknown[] | undefined,
      license = ARTWORK_LICENSE,
    ) => {
      if (value === undefined) return {};
      if (!Array.isArray(value)) return { [path]: value };
      return { [path]: jsonResponder(searchEnvelope(value, value.length, { license })) };
    };
    return installAicService(
      routedFetch({
        [ARTWORKS]: jsonResponder(envelope(artworks)),
        ...route(SOUNDS, kinds.sounds),
        ...route(SECTIONS, kinds.sections, SECTION_LICENSE),
        ...route(TEXTS, kinds.texts),
      }),
    );
  }

  const inContent = (result: Awaited<ReturnType<typeof get>>, expected: string) =>
    result.content.some((block) => block.type === 'text' && block.text.includes(expected));

  it('returns each record its sections and texts with the publication license and citation on both surfaces', async () => {
    const fetchFake = serveLinked(
      [
        artworkRecord(1, {
          sound_ids: [soundUuid(1)],
          section_ids: [520264, 36741370056],
          text_ids: [textUuid(1)],
        }),
        artworkRecord(2),
      ],
      {
        sounds: [soundRecord(soundUuid(1))],
        sections: [
          sectionRecord(36741370056),
          sectionRecord(520264, {
            title: `Cat. 2 ${NBSP}Paris Street; Rainy Day, 1877`,
            publication_title: 'Caillebotte <em>Paintings</em>',
          }),
        ],
        texts: [textRecord(textUuid(1), { title: 'Teacher Manual: American Art' })],
      },
    );
    const result = await get({ ids: [1, 2] });
    const out = structuredOf<GetRun>(result);
    expect(paths(fetchFake)).toEqual([
      '/artworks',
      '/sounds/search',
      '/sections/search',
      '/texts/search',
    ]);
    expect(idSearchesOf<number>(fetchFake, SECTIONS)).toEqual([
      { ids: [520264, 36741370056], fields: 'id,title,web_url,publication_title' },
    ]);
    expect(idSearchesOf(fetchFake, TEXTS)).toEqual([
      { ids: [textUuid(1)], fields: 'id,title,type,content' },
    ]);
    expect(out.artworks[0]?.publication_sections).toEqual([
      {
        id: 520264,
        title: 'Cat. 2 Paris Street; Rainy Day, 1877',
        publication_title: 'Caillebotte Paintings',
        web_url: 'https://publications.artic.edu/synthetic/reader/works/section/520264',
      },
      {
        id: 36741370056,
        title: 'Cat. 36741370056 Synthetic Entry, 1877',
        publication_title: 'Synthetic Paintings at the Art Institute of Chicago',
        web_url: 'https://publications.artic.edu/synthetic/reader/works/section/36741370056',
      },
    ]);
    expect(out.artworks[0]?.related_media).toEqual([
      {
        id: soundUuid(1),
        title: 'Synthetic stop 0001',
        url: `https://www.artic.edu/assets/${soundUuid(1)}`,
        type: 'sound',
      },
      {
        id: textUuid(1),
        title: 'Teacher Manual: American Art',
        url: `https://www.artic.edu/assets/${textUuid(1)}`,
        type: 'text',
      },
    ]);
    expect(out.artworks[1]).not.toHaveProperty('publication_sections');
    expect(out.license_text).toBe(ARTWORK_LICENSE);
    expect(out.publication_license_text).toBe(SECTION_LICENSE);
    expect(out.publication_citation).toBe(PUBLICATION_CITATION);
    expect(out).not.toHaveProperty('notice');

    const visible = markdownText(textOf(result));
    expect(visible).toContain(
      `Related media\nSynthetic stop 0001 (sound) · https://www.artic.edu/assets/${soundUuid(1)} · id ${soundUuid(1)}\nTeacher Manual: American Art (text) · https://www.artic.edu/assets/${textUuid(1)} · id ${textUuid(1)}`,
    );
    expect(visible).toContain(
      'Publication sections\nCat. 2 Paris Street; Rainy Day, 1877 · in Caillebotte Paintings · https://publications.artic.edu/synthetic/reader/works/section/520264 · id 520264\nCat. 36741370056 Synthetic Entry, 1877 · in Synthetic Paintings at the Art Institute of Chicago · https://publications.artic.edu/synthetic/reader/works/section/36741370056 · id 36741370056',
    );
    expect(visible).toContain(
      `License\n${ARTWORK_LICENSE}\nLicense for publication sections\n${SECTION_LICENSE}\nPublication citation: ${PUBLICATION_CITATION}`,
    );
    expect(textOf(result).match(/^### Publication sections$/gm)).toHaveLength(1);
    const { notice, ...output } = out;
    void notice;
    expect(getArtworks.format?.(output as never)).toEqual([{ type: 'text', text: textOf(result) }]);
  });

  it.each([
    ['links none', artworkRecord(1), {}],
    [
      'links sections that loaded nothing',
      artworkRecord(1, { section_ids: [1, 2] }),
      { sections: [sectionRecord(2, { web_url: 'ftp://publications.artic.edu/2' })] },
    ],
    [
      'links sounds and texts alone',
      artworkRecord(1, { sound_ids: [soundUuid(1)], text_ids: [textUuid(1)] }),
      { sounds: [soundRecord(soundUuid(1))], texts: [textRecord(textUuid(1))] },
    ],
  ])('carries no publication terms for a record that %s', async (_name, artwork, kinds) => {
    serveLinked([artwork], kinds);
    const result = await get({ ids: [1] });
    const out = structuredOf<GetRun>(result);
    expect(out.artworks[0]).not.toHaveProperty('publication_sections');
    expect(Object.keys(out).sort()).toEqual([
      'artworks',
      'deferred_ids',
      'license_text',
      'missing_ids',
    ]);
    expect(textOf(result)).not.toMatch(/publication (sections|citation)/i);
    expect(textOf(result)).toContain('\n## License\n');
  });

  it('loads none of the three kinds when related media is declined', async () => {
    const fetchFake = serveLinked(
      [artworkRecord(1, { sound_ids: [soundUuid(1)], section_ids: [1], text_ids: [textUuid(1)] })],
      {},
    );
    const result = await get({ ids: [1], include_related_media: false });
    const out = structuredOf<GetRun>(result);
    expect(paths(fetchFake)).toEqual(['/artworks']);
    expect(out.artworks[0]).not.toHaveProperty('publication_sections');
    expect(out.artworks[0]).not.toHaveProperty('related_media');
    expect(out).not.toHaveProperty('publication_license_text');
    expect(textOf(result)).not.toMatch(/publication sections|related media/i);
  });

  it('degrades on failed sections and texts with one notice on both surfaces, keeping the sounds', async () => {
    serveLinked(
      [artworkRecord(1, { sound_ids: [soundUuid(1)], section_ids: [1], text_ids: [textUuid(1)] })],
      {
        sounds: [soundRecord(soundUuid(1))],
        sections: textResponder(ES_BAD_REQUEST_TEXT, 400),
        texts: jsonResponder({}, 429),
      },
    );
    const result = await get({ ids: [1] });
    const out = structuredOf<GetRun>(result);
    const degraded =
      'The linked publication sections and text documents could not be loaded; the artwork records themselves are complete. Call artic_get_artworks again to retry.';
    expect(
      fieldOf<{ type: string }[]>(out.artworks[0], 'related_media').map((m) => m.type),
    ).toEqual(['sound']);
    expect(out.artworks[0]).not.toHaveProperty('publication_sections');
    expect(out.notice).toBe(degraded);
    expect(inContent(result, degraded)).toBe(true);
    expect(out).not.toHaveProperty('publication_license_text');
    expect(out).not.toHaveProperty('publication_citation');
    expect(JSON.stringify(result)).not.toContain('artic-test-index');
  });

  it('caps the sections at 100 ids and names the record left short on both surfaces', async () => {
    const fetchFake = serveLinked(
      [
        artworkRecord(1, { section_ids: range(99) }),
        artworkRecord(2, { section_ids: range(2, 100) }),
      ],
      { sections: range(101).map((id) => sectionRecord(id)) },
    );
    const result = await get({ ids: [1, 2] });
    const out = structuredOf<GetRun>(result);
    const capped =
      'Linked publication sections are capped at 100 per call; artwork 2 is missing some or all of them. Call artic_get_artworks with fewer ids to load them.';
    expect(idSearchesOf<number>(fetchFake, SECTIONS)[0]?.ids).toEqual(range(100));
    expect(fieldOf<unknown[]>(out.artworks[1], 'publication_sections')).toHaveLength(1);
    expect(out.notice).toBe(capped);
    expect(inContent(result, capped)).toBe(true);
    expect(out.publication_license_text).toBe(SECTION_LICENSE);
  });

  it('rethrows a cancellation during the sections load instead of degrading', async () => {
    const controller = new AbortController();
    const reason = new DOMException('cancelled by caller', 'AbortError');
    serveLinked([artworkRecord(1, { sound_ids: [soundUuid(1)], section_ids: [1] })], {
      sounds: [soundRecord(soundUuid(1))],
      sections: () => {
        controller.abort(reason);
        throw reason;
      },
    });
    await expect(handle(controller.signal)).rejects.toBe(reason);
  });

  it('prints the publication license heading over an empty license, as structuredContent carries it', async () => {
    serveLinked([artworkRecord(1, { section_ids: [1] })], {
      sections: jsonResponder(searchEnvelope([sectionRecord(1)], 1, { license: '' })),
    });
    const result = await get({ ids: [1] });
    expect(structuredOf<GetRun>(result).publication_license_text).toBe('');
    expect(structuredOf<GetRun>(result).notice).toContain('Publication terms are unknown');
    expect(inContent(result, 'Publication terms are unknown')).toBe(true);
    expect(textOf(result)).toContain(
      '\n\n## License for publication sections\n>\n\n**Publication citation:** Publication sections © Art Institute of Chicago and third parties, https://www.artic.edu/terms — credit the author and the museum, and cite the section title, publication title and original web_url.',
    );
  });

  it('keeps hostile section text and URLs inside their list item and the license inside its quote', async () => {
    const license = 'Notice line one\r\n# Injected license [x](https://x.test)\u0007';
    serveLinked([artworkRecord(1, { section_ids: [1] })], {
      sections: jsonResponder(
        searchEnvelope(
          [
            sectionRecord(1, {
              title: HOSTILE_INLINE,
              publication_title: HOSTILE_INLINE,
              web_url: 'https://publications.artic.edu/a[1]\n# Injected url',
            }),
          ],
          1,
          { license },
        ),
      ),
    });
    const result = await get({ ids: [1] });
    const text = textOf(result);
    const [record] = structuredOf<GetRun>(result).artworks;
    expect(text).toContain(
      `- ${HOSTILE_CONVERTED_RENDERED} · in ${HOSTILE_CONVERTED_RENDERED} · [https://publications.artic.edu/a%5B1%5D%0A#%20Injected%20url](<https://publications.artic.edu/a%5B1%5D%0A#%20Injected%20url>) · id 1`,
    );
    expect(text).toContain(
      '## License for publication sections\n> Notice line one\n> \\# Injected license \\[x\\](https://x.test)',
    );
    expect(hasNoUnsafeCharacters(text)).toBe(true);
    expect(text.split('\n').filter((line) => /^#{1,6} Injected/.test(line))).toEqual([]);
    expect(fieldOf<{ web_url: string }[]>(record, 'publication_sections')[0]?.web_url).toBe(
      'https://publications.artic.edu/a[1]\n# Injected url',
    );
    expect(structuredOf<GetRun>(result).publication_license_text).toBe(license);
  });

  it('marks a section without a title or publication as untitled and still prints its page', async () => {
    serveLinked([artworkRecord(1, { section_ids: [5] })], {
      sections: [sectionRecord(5, { title: null, publication_title: null })],
    });
    const result = await get({ ids: [1] });
    const [record] = structuredOf<GetRun>(result).artworks;
    expect(record?.publication_sections).toEqual([
      {
        id: 5,
        title: '',
        publication_title: '',
        web_url: 'https://publications.artic.edu/synthetic/reader/works/section/5',
      },
    ]);
    expect(markdownText(textOf(result))).toContain(
      '(untitled) · in (untitled) · https://publications.artic.edu/synthetic/reader/works/section/5 · id 5',
    );
  });

  it('advertises the added fields as optional and requires what it always did', () => {
    const schema = z.toJSONSchema(getArtworks.output) as unknown as {
      properties: { artworks: { items: { properties: object; required: string[] } } };
      required: string[];
    };
    expect(schema.required).toStrictEqual([
      'artworks',
      'missing_ids',
      'deferred_ids',
      'license_text',
    ]);
    const record = schema.properties.artworks.items;
    expect(Object.keys(record.properties)).toContain('publication_sections');
    expect(record.required).toStrictEqual([
      'id',
      'title',
      'main_reference_number',
      'is_public_domain',
      'is_on_view',
      'web_url',
      'artist_ids',
      'styles',
      'subjects',
      'materials',
      'techniques',
      'themes',
    ]);
  });

  type ImageUrls = {
    properties: { url: { description: string }; url_large: { description: string } };
  };
  const imageSchemas = () => {
    const record = (
      z.toJSONSchema(getArtworks.output) as unknown as {
        properties: {
          artworks: {
            items: { properties: { image: ImageUrls; alt_images: { items: ImageUrls } } };
          };
        };
      }
    ).properties.artworks.items.properties;
    return { primary: record.image.properties, alternate: record.alt_images.items.properties };
  };

  it('describes the display URL as 843 px or the narrower source, and the large URL by its minimum source width and redirect', () => {
    for (const urls of Object.values(imageSchemas())) {
      expect(urls.url.description).toMatch(/^IIIF image 843 px wide/);
      expect(urls.url.description).toContain('or the source width when the source is narrower');
      expect(urls.url_large.description).toBe(
        'IIIF image requested 1686 px wide; present only for public-domain works whose source is at least 1686 px wide or of unknown width. The museum may redirect it to the 843 px url.',
      );
    }
  });

  // The IIIF server answers 403 to an 843 px request on a source narrower than that (an
  // alternate of artwork 3538 is 545 px), so the URL is always present but not always served.
  it('says the display URL is present for every image, never that it is available', () => {
    const { primary, alternate } = imageSchemas();
    expect(primary.url.description).toContain('present for every image, public domain or not');
    expect(alternate.url.description).toContain(
      'present for every alternate, public domain or not',
    );
    for (const { url } of [primary, alternate]) expect(url.description).not.toMatch(/available/);
  });
});

// --- format() ----------------------------------------------------------------------------------------------

describe('artic_get_artworks format', () => {
  it('renders every record id, title, link, categorization, and the id bookkeeping from structuredContent', async () => {
    serve(
      [
        artworkRecord(1, {
          alt_titles: ['Other Title'],
          artist_ids: [900, 901],
          dimensions: '10 x 10 cm',
          edition: '1/10',
          on_loan_display: 'On loan from a synthetic lender',
          style_titles: ['Impressionism', 'Realism'],
          alt_image_ids: [ALT_IMAGE_ID],
          provenance_text: 'Owner A\nOwner B',
          description: '<p>A description.</p>',
        }),
        artworkRecord(2),
      ],
      [],
    );
    const result = await get({ ids: [1, 2, 3] });
    const out = structuredOf<GetRun>(result);
    const text = textOf(result);
    expect(text).toContain('# Artworks (2 records)');
    for (const artwork of out.artworks) {
      expect(text).toContain(`(id ${artwork.id})`);
      expect(text).toContain(String(artwork.title));
      expect(text).toContain(String(artwork.web_url));
      expect(text).toContain(String(artwork.manifest_url));
    }
    expect(text).toContain('- **Reference number:** 1.1900');
    expect(text).toContain('- **Alternate titles:** Other Title');
    expect(text).toContain('- **Artist ids:** 900, 901');
    expect(text).toContain('- **Dimensions:** 10 x 10 cm');
    expect(text).toContain('- **Edition:** 1/10');
    expect(text).toContain('- **On loan:** On loan from a synthetic lender');
    expect(text).toContain('- **Styles:** Impressionism; Realism');
    expect(text).toContain('- **Classification:** oil on canvas');
    expect(markdownText(text)).toContain(
      `display ${IIIF_URL}/${ALT_IMAGE_ID}/full/843,/0/default.jpg`,
    );
    expect(text).toContain('### Description\n> A description.');
    expect(text).toContain('### Provenance\n> Owner A Owner B');
    expect(text).toContain('**Missing ids:** 3');
    expect(text).toContain('**Deferred ids:** none');
    expect(text).toContain(`**Description attribution:** ${DESCRIPTION_ATTRIBUTION}`);
    expect(markdownText(text)).toContain(ARTWORK_LICENSE);
  });

  it('says there are no records when every id is missing', async () => {
    serve([]);
    const text = textOf(await get({ ids: [1] }));
    expect(text).toContain('No records.');
    expect(text).toContain('**Missing ids:** 1');
  });

  it('equals the format() of the structured output', async () => {
    serve(records([1, 2]));
    const result = await get({ ids: [1, 2], include_related_media: false });
    const { notice, ...output } = structuredOf<GetRun>(result);
    void notice;
    expect(getArtworks.format?.(output as never)).toEqual([{ type: 'text', text: textOf(result) }]);
  });

  it('lists related media with its type, URL, and id, and encodes brackets in printed URLs', async () => {
    const uuid = soundUuid(1);
    serve(
      [withSounds(1, 1, 1)],
      [soundRecord(uuid, { content: 'https://www.artic.edu/assets/a[1]', title: 'A stop' })],
    );
    const result = await get({ ids: [1] });
    const text = textOf(result);
    expect(text).toContain('### Related media');
    expect(markdownText(text)).toContain(
      `A stop (sound) · https://www.artic.edu/assets/a%5B1%5D · id ${uuid}`,
    );
    expect(text).not.toContain('a[1]');
    const [record] = structuredOf<GetRun>(result).artworks;
    expect(fieldOf<{ url: string }[]>(record, 'related_media')[0]?.url).toBe(
      'https://www.artic.edu/assets/a[1]',
    );
  });

  it('prints a related-media type on one line, so its closing parenthesis cannot open a list', async () => {
    const uuid = soundUuid(1);
    serve([withSounds(1, 1, 1)], [soundRecord(uuid, { title: 'A', type: 'Audio\r\n1' })]);
    const result = await get({ ids: [1] });
    const blocks = markdownBlocks(textOf(result));
    expect(blocks).toContainEqual(
      bulletItem(`A (Audio 1) · https://www.artic.edu/assets/${uuid} · id ${uuid}`),
    );
    expect(blocks.filter((block) => block.containers.includes('ordered_list'))).toEqual([]);
    const [record] = structuredOf<GetRun>(result).artworks;
    expect(fieldOf<{ type: string }[]>(record, 'related_media')[0]?.type).toBe('Audio\r\n1');
  });

  it('keeps a hostile related-media id and asset URL inside their list item', async () => {
    const id = 'uuid\r\n# Injected id';
    serve(
      [artworkRecord(1, { sound_ids: [id] })],
      [soundRecord(id, { content: 'https://www.artic.edu/assets/x\n# Injected url', title: 'A' })],
    );
    const result = await get({ ids: [1] });
    const text = textOf(result);
    expect(markdownBlocks(text)).toContainEqual(
      bulletItem(
        'A (sound) · https://www.artic.edu/assets/x%0A#%20Injected%20url · id uuid\n# Injected id',
      ),
    );
    expect(text.split('\n').filter((line) => line.startsWith('# Injected'))).toEqual([]);
    const [record] = structuredOf<GetRun>(result).artworks;
    expect(fieldOf<{ id: string }[]>(record, 'related_media')[0]?.id).toBe(id);
  });

  it('keeps hostile upstream text out of inline slots and quotes free text line by line', async () => {
    const freeText = 'Line one\r\n# Injected heading\r\n\r\nLine three\u0007\u202e';
    serve(
      [
        artworkRecord(1, {
          title: 'Study&#13;&#10;# Injected title &lt;x&gt; [y]',
          alt_titles: [HOSTILE_INLINE],
          main_reference_number: HOSTILE_INLINE,
          artist_display: HOSTILE_INLINE,
          date_qualifier_title: HOSTILE_INLINE,
          dimensions: HOSTILE_INLINE,
          credit_line: HOSTILE_INLINE,
          copyright_notice: HOSTILE_INLINE,
          edition: HOSTILE_INLINE,
          classification_title: HOSTILE_INLINE,
          style_title: HOSTILE_INLINE,
          style_titles: [HOSTILE_INLINE],
          subject_titles: [HOSTILE_INLINE],
          material_titles: [HOSTILE_INLINE],
          technique_titles: [HOSTILE_INLINE],
          theme_titles: [HOSTILE_INLINE],
          on_loan_display: HOSTILE_INLINE,
          inscriptions: freeText,
          provenance_text: freeText,
          exhibition_history: freeText,
          publication_history: freeText,
          description: 'First<br># Injected description<br>Third',
          short_description: 'Short<br># Injected short',
          catalogue_display: 'Cat<br># Injected catalogue',
          sound_ids: [soundUuid(1)],
        }),
      ],
      [soundRecord(soundUuid(1), { title: HOSTILE_INLINE, type: HOSTILE_INLINE })],
    );
    const result = await get({
      ids: [1],
      sections: [
        'description',
        'provenance',
        'exhibition_history',
        'publication_history',
        'catalogue',
      ],
    });
    const text = textOf(result);
    const [record] = structuredOf<GetRun>(result).artworks;

    expect(text).toContain('## Study # Injected title \\<x> \\[y\\] (id 1)');
    expect(text).toContain(`- **Artist:** ${HOSTILE_INLINE_RENDERED} · artist_id 900`);
    expect(text).toContain(`- **Reference number:** ${HOSTILE_INLINE_RENDERED}`);
    expect(text).toContain(`- **Alternate titles:** ${HOSTILE_CONVERTED_RENDERED}`);
    expect(text).toContain(`- **Date qualifier:** ${HOSTILE_INLINE_RENDERED}`);
    expect(text).toContain(`- **Dimensions:** ${HOSTILE_INLINE_RENDERED}`);
    expect(text).toContain(`- **Credit line:** ${HOSTILE_INLINE_RENDERED}`);
    expect(text).toContain(`- **Copyright notice:** ${HOSTILE_INLINE_RENDERED}`);
    expect(text).toContain(`- **Edition:** ${HOSTILE_INLINE_RENDERED}`);
    expect(text).toContain(`- **Classification:** ${HOSTILE_INLINE_RENDERED}`);
    expect(text).toContain(`- **Style:** ${HOSTILE_INLINE_RENDERED}`);
    for (const label of ['Styles', 'Subjects', 'Materials', 'Techniques', 'Themes']) {
      expect(text).toContain(`- **${label}:** ${HOSTILE_INLINE_RENDERED}`);
    }
    expect(text).toContain(`- **On loan:** ${HOSTILE_CONVERTED_RENDERED}`);
    expect(text).toContain(
      `- ${HOSTILE_CONVERTED_RENDERED} (${HOSTILE_ONE_LINE_RENDERED}) · [https://www.artic.edu/assets/${soundUuid(1)}](<https://www.artic.edu/assets/${soundUuid(1)}>)`,
    );
    const blocks = markdownBlocks(text);
    expect(blocks.filter((block) => block.type === 'heading').map((block) => block.text)).toEqual([
      'Artworks (1 records)',
      'Study # Injected title <x> [y] (id 1)',
      'Inscriptions',
      'Short description',
      'Description',
      'Provenance',
      'Exhibition history',
      'Publication history',
      'Catalogue',
      'Related media',
      'License',
    ]);
    expect(blocks).toContainEqual(bulletItem(`Artist: ${HOSTILE_INLINE_TEXT} · artist_id 900`));
    for (const label of [
      'Reference number',
      'Date qualifier',
      'Dimensions',
      'Credit line',
      'Copyright notice',
      'Edition',
      'Classification',
      'Style',
      'Styles',
      'Subjects',
    ]) {
      expect(blocks).toContainEqual(bulletItem(`${label}: ${HOSTILE_INLINE_TEXT}`));
    }

    expect(text).toContain('### Inscriptions\n> Line one\n> \\# Injected heading\n>\n> Line three');
    for (const heading of ['Provenance', 'Exhibition history', 'Publication history']) {
      expect(text).toContain(`### ${heading}\n> Line one # Injected heading\n>\n> Line three`);
    }
    expect(text).toContain('> First\n> \\# Injected description\n> Third');
    expect(text).toContain('> Short\n> \\# Injected short');
    expect(text).toContain('> Cat\n> \\# Injected catalogue');

    expect(hasNoUnsafeCharacters(text)).toBe(true);
    const bareHeadings = text.split('\n').filter((line) => /^#{1,6} (Injected|Fake)/.test(line));
    expect(bareHeadings).toEqual([]);

    expect(record?.title).toBe('Study\n# Injected title <x> [y]');
    expect(record?.artist_display).toBe(HOSTILE_INLINE);
    expect(record?.dimensions).toBe(HOSTILE_INLINE);
    expect(record?.inscriptions).toBe('Line one\n# Injected heading\n\nLine three\u0007‮');
    expect(record?.provenance).toBe('Line one # Injected heading\n\nLine three\u0007‮');
  });

  it('reads back every line of a multi-line catalog field from content[], as structuredContent holds it', async () => {
    const values = MULTI_LINE_VALUES;
    serve([
      artworkRecord(1, {
        artist_display: values.artist_display,
        date_display: values.date_display,
        medium_display: values.medium,
        dimensions: values.dimensions,
        credit_line: values.credit_line,
        copyright_notice: values.copyright_notice,
        edition: values.edition,
      }),
    ]);
    const result = await get({ ids: [1], sections: [], include_related_media: false });
    const [record] = structuredOf<GetRun>(result).artworks;
    const blocks = markdownBlocks(textOf(result));
    for (const [label, field, after] of [
      ['Artist', 'artist_display', ' · artist_id 900'],
      ['Date', 'date_display', ' · start 1890 · end 1890'],
      ['Medium', 'medium', ''],
      ['Dimensions', 'dimensions', ''],
      ['Credit line', 'credit_line', ''],
      ['Copyright notice', 'copyright_notice', ''],
      ['Edition', 'edition', ''],
    ] as const) {
      expect(record?.[field]).toBe(values[field]);
      expect(blocks).toContainEqual(bulletItem(`${label}: ${asLines(values[field])}${after}`));
    }
  });

  it('renders link, image, and decoded HTML in quoted free text as inert text', async () => {
    const provenance = 'See [the file](https://x.test/f) and ![p](https://x.test/p.png)​.';
    serve([
      artworkRecord(1, {
        description: '<p>&lt;img src=x onerror=alert(1)&gt; is shown.</p>',
        provenance_text: provenance,
      }),
    ]);
    const result = await get({ ids: [1], include_related_media: false });
    const text = textOf(result);
    const [record] = structuredOf<GetRun>(result).artworks;

    expect(text).toContain('### Description\n> \\<img src=x onerror=alert(1)> is shown.');
    expect(text).toContain(
      '### Provenance\n> See \\[the file\\](https://x.test/f) and !\\[p\\](https://x.test/p.png).',
    );
    expect(record?.description).toBe('<img src=x onerror=alert(1)> is shown.');
    expect(record?.provenance).toBe(provenance);
  });
});

// --- failures on the primary call ------------------------------------------------------------------------------

describe('artic_get_artworks upstream failures', () => {
  it.each(UPSTREAM_FAILURES)(
    'fails the call on $name from the batch fetch',
    async ({ responder, options, code, reason, forbidden }) => {
      const fetchFake = installAicService(scriptedFetch(responder), options);
      const result = await get({ ids: [1, 2] });
      const error = errorOf(result);
      expect(error.code).toBe(code);
      if (reason) {
        const hint = recoveryFor(getArtworks, reason);
        expect(error.data.reason).toBe(reason);
        expect(error.data.recovery?.hint).toBe(hint);
        expect(textOf(result)).toContain(`Recovery: ${hint}`);
      }
      for (const leak of forbidden ?? []) {
        expect(JSON.stringify(result)).not.toContain(leak);
      }
      expect(fetchFake.mock.calls.every(([url]) => new URL(url).pathname === ARTWORKS)).toBe(true);
    },
  );

  it('declares exactly the three shared service reasons', () => {
    expect(getArtworks.errors?.map((entry) => [entry.reason, entry.code])).toEqual([
      ['rate_limited', JsonRpcErrorCode.RateLimited],
      ['request_blocked', JsonRpcErrorCode.Forbidden],
      ['upstream_rejected_query', JsonRpcErrorCode.InternalError],
    ]);
  });
});
