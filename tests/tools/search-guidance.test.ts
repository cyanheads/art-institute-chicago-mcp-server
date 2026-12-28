/**
 * @fileoverview Caller guidance in search schemas and throttled tool responses.
 * @module tests/tools/search-guidance.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it } from 'vitest';
import { findEvents } from '@/mcp-server/tools/definitions/find-events.tool.js';
import { getArtworks } from '@/mcp-server/tools/definitions/get-artworks.tool.js';
import { lookupVocabulary } from '@/mcp-server/tools/definitions/lookup-vocabulary.tool.js';
import { readCatalogueSection } from '@/mcp-server/tools/definitions/read-catalogue-section.tool.js';
import { searchArtists } from '@/mcp-server/tools/definitions/search-artists.tool.js';
import { searchArtworks } from '@/mcp-server/tools/definitions/search-artworks.tool.js';
import { searchAudioGuide } from '@/mcp-server/tools/definitions/search-audio-guide.tool.js';
import { searchCatalogues } from '@/mcp-server/tools/definitions/search-catalogues.tool.js';
import { searchExhibitions } from '@/mcp-server/tools/definitions/search-exhibitions.tool.js';
import { disposeAicService } from '@/services/aic/aic-service.js';
import { jsonResponder, scriptedFetch } from '../fixtures/aic-service-kit.js';
import { errorOf, installAicService, textOf } from '../fixtures/aic-tool-kit.js';

afterEach(disposeAicService);

it('explains stop words in the artist name query', () => {
  expect(z.toJSONSchema(searchArtists.input, { io: 'input' })).toMatchObject({
    properties: { query: { description: expect.stringMatching(/ignor.*stop words/i) } },
  });
});

/** Matches a JSON Schema whose query description contains `text`. */
const queryDescribing = (text: string) => ({
  properties: { query: { description: expect.stringContaining(text) } },
});

it.each([
  ['artic_search_artworks', searchArtworks.input, 'artwork'],
  ['artic_search_exhibitions', searchExhibitions.input, 'exhibition'],
  ['artic_search_artists', searchArtists.input, 'agent'],
  ['artic_search_audio_guide', searchAudioGuide.input, 'stop'],
  ['artic_search_catalogues', searchCatalogues.input, 'section'],
  ['artic_find_events', findEvents.input, 'event'],
] as const)('says %s query needs a word or number and * alone matches all', (_name, input, row) => {
  expect(z.toJSONSchema(input, { io: 'input' })).toMatchObject(
    queryDescribing(`Needs a word or number; * alone matches every ${row}`),
  );
});

it.each([
  ['artic_search_artworks', searchArtworks.input],
  ['artic_search_exhibitions', searchExhibitions.input],
  ['artic_search_audio_guide', searchAudioGuide.input],
  ['artic_search_catalogues', searchCatalogues.input],
  ['artic_find_events', findEvents.input],
] as const)('says %s query ignores punctuation standing alone', (_name, input) => {
  expect(z.toJSONSchema(input, { io: 'input' })).toMatchObject(
    queryDescribing('punctuation standing alone such as &'),
  );
});

it.each([
  ['artic_search_artworks', () => runToolContract(searchArtworks, {})],
  ['artic_search_artists', () => runToolContract(searchArtists, { query: 'Monet' })],
  ['artic_search_exhibitions', () => runToolContract(searchExhibitions, {})],
  ['artic_search_audio_guide', () => runToolContract(searchAudioGuide, { query: 'Monet' })],
  ['artic_lookup_vocabulary', () => runToolContract(lookupVocabulary, { vocabulary: 'style' })],
  ['artic_get_artworks', () => runToolContract(getArtworks, { ids: [7] })],
  ['artic_search_catalogues', () => runToolContract(searchCatalogues, { query: 'Monet' })],
  ['artic_read_catalogue_section', () => runToolContract(readCatalogueSection, { id: 7 })],
  ['artic_find_events', () => runToolContract(findEvents, {})],
])('gives a retry for the throttled operation on %s', async (name, call) => {
  installAicService(scriptedFetch(jsonResponder({}, 429, { 'retry-after': '30' })));
  const result = await call();
  const error = errorOf(result);
  expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
  expect(error.data).toMatchObject({ reason: 'rate_limited', retryable: true });
  const hint = error.data.recovery?.hint;
  expect(hint).toContain(name);
  expect(textOf(result)).toContain(name);
  if (name !== 'artic_get_artworks') {
    expect(hint).not.toContain('artic_get_artworks');
    expect(textOf(result)).not.toContain('artic_get_artworks');
  }
});
