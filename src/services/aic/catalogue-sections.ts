/**
 * @fileoverview Catalogue search and single-section reads on the shared Art Institute client.
 * @module services/aic/catalogue-sections
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { TTL_MS } from './aic-client.js';
import { boolQuery, rankingParam, simpleQuery } from './aic-query.js';
import { getAicService } from './aic-service.js';
import { definedOnly, htmlField, httpUrl, pageWindow } from './aic-text.js';
import { PUBLICATION_CITATION } from './artwork-records.js';
import { IntIdListingSchema, PagedSearchSchema } from './types.js';

const FIELDS = 'id,title,web_url,publication_id,publication_title,artwork_id,accession';

// Never serve licensed material without the museum's notice, or mistake a missing body for empty text.
const info = z.object({ license_text: z.string().regex(/\S/) });
const row = z.looseObject({
  id: z.int(),
  artwork_id: z.int().nullish(),
  publication_id: z.int().nullish(),
});
const searchSchema = PagedSearchSchema.extend({ info, data: z.array(row) });
const readSchema = IntIdListingSchema.extend({
  info,
  data: z.array(row.extend({ content: z.string() })),
});

function metadata(raw: z.infer<typeof row>) {
  return {
    id: raw.id,
    title: htmlField(raw.title) ?? '',
    publication_title: htmlField(raw.publication_title) ?? '',
    ...definedOnly({
      publication_id: raw.publication_id ?? undefined,
      artwork_id: raw.artwork_id ?? undefined,
      accession: htmlField(raw.accession),
      web_url: httpUrl(raw.web_url),
    }),
  };
}

interface CatalogueSearch {
  artwork_id?: number | undefined;
  limit: number;
  page: number;
  publication_id?: number | undefined;
  query?: string | undefined;
}

/** Search full text without downloading it. The id filters name recorded museum relationships. */
export async function searchSections(input: CatalogueSearch, ctx: Context) {
  const { artwork_id, publication_id, query } = input;
  const filter = [];
  if (artwork_id !== undefined) filter.push({ term: { artwork_id } });
  if (publication_id !== undefined) filter.push({ term: { publication_id } });
  const must = query ? [simpleQuery(query, ['title', 'content'])] : [];
  const envelope = await getAicService().client.search(
    '/sections/search',
    {
      ...rankingParam(query),
      ...boolQuery(must, filter),
      ...pageWindow(input.page, input.limit).request,
      fields: FIELDS,
    },
    searchSchema,
    TTL_MS.search,
    ctx,
  );
  return {
    total: envelope.pagination.total,
    sections: envelope.data.map(metadata),
    license_text: envelope.info.license_text,
    source_citation: PUBLICATION_CITATION,
  };
}

/** Only an explicit reader request loads content. All text pages of the id share one cache key. */
export async function getSection(id: number, ctx: Context) {
  const envelope = await getAicService().client.request(
    '/sections',
    { ids: String(id), fields: `${FIELDS},content` },
    readSchema,
    TTL_MS.record,
    ctx,
  );
  const record = envelope.data.find((item) => item.id === id);
  if (!record) return;
  return {
    section: metadata(record),
    html: record.content,
    license_text: envelope.info.license_text,
    source_citation: PUBLICATION_CITATION,
  };
}
