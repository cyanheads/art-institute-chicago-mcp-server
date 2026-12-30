/**
 * @fileoverview Search and single-record reads for scholarly catalogues, digital publications,
 * museum articles, and press releases on the shared Art Institute client.
 * @module services/aic/catalogue-sections
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { TTL_MS } from './aic-client.js';
import { boolQuery, rankingParam, simpleQuery } from './aic-query.js';
import { getAicService, LINKED_LOAD_MAX_WAIT_MS } from './aic-service.js';
import { articleWebUrl, definedOnly, htmlField, httpUrl, pageWindow } from './aic-text.js';
import { PUBLICATION_CITATION } from './artwork-records.js';
import { IntIdListingSchema, PagedSearchSchema } from './types.js';

export const CATALOGUE_SOURCES = [
  'catalogues',
  'digital_publications',
  'articles',
  'press_releases',
] as const;

export type CatalogueSource = (typeof CATALOGUE_SOURCES)[number];

export interface SectionMetadata {
  accession?: string;
  artwork_id?: number;
  author?: string;
  id: number;
  publication_id?: number;
  publication_title?: string;
  source: CatalogueSource;
  title: string;
  web_url?: string;
}

const CATALOGUE_FIELDS = 'id,title,web_url,publication_id,publication_title,artwork_id,accession';
const DIGITAL_PUBLICATION_FIELDS = 'id,title,web_url,author_display,digital_publication_id';
const ARTICLE_FIELDS = 'id,title';
const PRESS_RELEASE_FIELDS = 'id,title,web_url';

const SOURCE_CITATIONS: Record<CatalogueSource, string> = {
  catalogues: PUBLICATION_CITATION,
  digital_publications:
    'Digital publication articles © Art Institute of Chicago and third parties, https://www.artic.edu/terms — credit the author and the museum, and cite the article title, publication title and web_url.',
  articles:
    'Museum articles © Art Institute of Chicago and third parties, https://www.artic.edu/terms — credit the author and the museum, and cite the article title and web_url.',
  press_releases:
    'Museum press releases © Art Institute of Chicago and third parties, https://www.artic.edu/terms — credit the museum and cite the release title and web_url.',
};

// Never serve licensed material without the museum's notice, or mistake a missing body for empty text.
const info = z.object({ license_text: z.string().regex(/\S/) });
const catalogueRow = z.looseObject({
  id: z.int(),
  artwork_id: z.int().nullish(),
  publication_id: z.int().nullish(),
});
const digitalPublicationRow = z.looseObject({
  id: z.int(),
  digital_publication_id: z.int().nullish(),
});
const plainRow = z.looseObject({ id: z.int() });

const catalogueSearchSchema = PagedSearchSchema.extend({ info, data: z.array(catalogueRow) });
const digitalPublicationSearchSchema = PagedSearchSchema.extend({
  info,
  data: z.array(digitalPublicationRow),
});
const plainSearchSchema = PagedSearchSchema.extend({ info, data: z.array(plainRow) });

const catalogueReadSchema = IntIdListingSchema.extend({
  info,
  data: z.array(catalogueRow.extend({ content: z.string() })),
});
const digitalPublicationReadSchema = IntIdListingSchema.extend({
  info,
  data: z.array(digitalPublicationRow.extend({ copy: z.string().nullable() })),
});
const plainReadSchema = IntIdListingSchema.extend({
  info,
  data: z.array(plainRow.extend({ copy: z.string().nullable() })),
});

function catalogueMetadata(raw: z.infer<typeof catalogueRow>): SectionMetadata {
  return {
    source: 'catalogues',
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

function digitalPublicationMetadata(
  raw: z.infer<typeof digitalPublicationRow>,
  titles: ReadonlyMap<number, string>,
): SectionMetadata {
  const pubId = raw.digital_publication_id ?? undefined;
  return {
    source: 'digital_publications',
    id: raw.id,
    title: htmlField(raw.title) ?? '',
    ...definedOnly({
      author: htmlField(raw.author_display),
      publication_id: pubId,
      publication_title: pubId !== undefined ? titles.get(pubId) : undefined,
      web_url: httpUrl(raw.web_url),
    }),
  };
}

function articleMetadata(raw: z.infer<typeof plainRow>): SectionMetadata {
  return {
    source: 'articles',
    id: raw.id,
    title: htmlField(raw.title) ?? '',
    web_url: articleWebUrl(raw.id),
  };
}

function pressReleaseMetadata(raw: z.infer<typeof plainRow>): SectionMetadata {
  return {
    source: 'press_releases',
    id: raw.id,
    title: htmlField(raw.title) ?? '',
    ...definedOnly({ web_url: httpUrl(raw.web_url) }),
  };
}

/**
 * Secondary lookup for digital publication titles. Degrades cleanly on operational failures
 * so primary records still return; caller cancellation always rethrows.
 */
async function loadDigitalPublicationTitles(
  pubIds: readonly number[],
  toolName: 'artic_search_catalogues' | 'artic_read_catalogue_section',
  ctx: Context,
): Promise<{ notices: string[]; titles: Map<number, string> }> {
  const titles = new Map<number, string>();
  if (pubIds.length === 0) return { notices: [], titles };
  ctx.signal.throwIfAborted();
  try {
    const { found } = await getAicService().client.getByIds(
      '/digital-publications',
      pubIds,
      'id,title',
      ctx,
      { maxWaitMs: LINKED_LOAD_MAX_WAIT_MS, priority: 'secondary' },
    );
    for (const item of found) {
      const title = htmlField(item.title);
      if (title !== undefined) titles.set(item.id, title);
    }
    return { notices: [], titles };
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (!(error instanceof McpError)) throw error;
    if (error.code === JsonRpcErrorCode.RequestCancelled) throw error;
    const notice = `Digital publication titles could not be loaded; call ${toolName} again to retry.`;
    ctx.log.warning(
      'Digital publication titles could not be loaded; returning records without them',
      { code: error.code, error: error.message },
    );
    return { notices: [notice], titles };
  }
}

interface CatalogueSearch {
  artwork_id?: number | undefined;
  limit: number;
  page: number;
  publication_id?: number | undefined;
  query?: string | undefined;
  source: CatalogueSource;
}

export interface SearchSectionsResult {
  license_text: string;
  notices: string[];
  sections: SectionMetadata[];
  source_citation: string;
  total: number;
}

/** Search full text without downloading it. The id filters name recorded museum relationships. */
export async function searchSections(
  input: CatalogueSearch,
  ctx: Context,
): Promise<SearchSectionsResult> {
  const { artwork_id, publication_id, query, source } = input;
  const paging = pageWindow(input.page, input.limit).request;
  const ranking = rankingParam(query);

  switch (source) {
    case 'catalogues': {
      const filter = [];
      if (artwork_id !== undefined) filter.push({ term: { artwork_id } });
      if (publication_id !== undefined) filter.push({ term: { publication_id } });
      const must = query ? [simpleQuery(query, ['title', 'content'])] : [];
      const envelope = await getAicService().client.search(
        '/sections/search',
        { ...ranking, ...boolQuery(must, filter), ...paging, fields: CATALOGUE_FIELDS },
        catalogueSearchSchema,
        TTL_MS.search,
        ctx,
      );
      return {
        total: envelope.pagination.total,
        sections: envelope.data.map(catalogueMetadata),
        license_text: envelope.info.license_text,
        source_citation: SOURCE_CITATIONS.catalogues,
        notices: [],
      };
    }
    case 'digital_publications': {
      const filter =
        publication_id !== undefined ? [{ term: { digital_publication_id: publication_id } }] : [];
      const must = query ? [simpleQuery(query, ['title', 'copy'])] : [];
      const envelope = await getAicService().client.search(
        '/digital-publication-articles/search',
        { ...ranking, ...boolQuery(must, filter), ...paging, fields: DIGITAL_PUBLICATION_FIELDS },
        digitalPublicationSearchSchema,
        TTL_MS.search,
        ctx,
      );
      const pubIds = [
        ...new Set(
          envelope.data.flatMap((item) =>
            typeof item.digital_publication_id === 'number' ? [item.digital_publication_id] : [],
          ),
        ),
      ];
      const { titles, notices } = await loadDigitalPublicationTitles(
        pubIds,
        'artic_search_catalogues',
        ctx,
      );
      return {
        total: envelope.pagination.total,
        sections: envelope.data.map((item) => digitalPublicationMetadata(item, titles)),
        license_text: envelope.info.license_text,
        source_citation: SOURCE_CITATIONS.digital_publications,
        notices,
      };
    }
    case 'articles': {
      const must = query ? [simpleQuery(query, ['title', 'copy'])] : [];
      const envelope = await getAicService().client.search(
        '/articles/search',
        { ...ranking, ...boolQuery(must, []), ...paging, fields: ARTICLE_FIELDS },
        plainSearchSchema,
        TTL_MS.search,
        ctx,
      );
      return {
        total: envelope.pagination.total,
        sections: envelope.data.map(articleMetadata),
        license_text: envelope.info.license_text,
        source_citation: SOURCE_CITATIONS.articles,
        notices: [],
      };
    }
    case 'press_releases': {
      const must = query ? [simpleQuery(query, ['title', 'copy'])] : [];
      const envelope = await getAicService().client.search(
        '/press-releases/search',
        { ...ranking, ...boolQuery(must, []), ...paging, fields: PRESS_RELEASE_FIELDS },
        plainSearchSchema,
        TTL_MS.search,
        ctx,
      );
      return {
        total: envelope.pagination.total,
        sections: envelope.data.map(pressReleaseMetadata),
        license_text: envelope.info.license_text,
        source_citation: SOURCE_CITATIONS.press_releases,
        notices: [],
      };
    }
    default: {
      const exhaustive: never = source;
      throw new Error(`Unsupported catalogue source: ${String(exhaustive)}`);
    }
  }
}

export interface SectionRecord {
  body: string | null;
  license_text: string;
  notices: string[];
  parseParts: boolean;
  section: SectionMetadata;
  source_citation: string;
}

/** Only an explicit reader request loads text. All text pages of an id and source share one cache key. */
export async function getSection(
  id: number,
  source: CatalogueSource,
  ctx: Context,
): Promise<SectionRecord | undefined> {
  switch (source) {
    case 'catalogues': {
      const envelope = await getAicService().client.request(
        '/sections',
        { ids: String(id), fields: `${CATALOGUE_FIELDS},content` },
        catalogueReadSchema,
        TTL_MS.record,
        ctx,
      );
      const record = envelope.data.find((item) => item.id === id);
      if (!record) return;
      return {
        section: catalogueMetadata(record),
        body: record.content,
        parseParts: true,
        license_text: envelope.info.license_text,
        source_citation: SOURCE_CITATIONS.catalogues,
        notices: [],
      };
    }
    case 'digital_publications': {
      const envelope = await getAicService().client.request(
        '/digital-publication-articles',
        { ids: String(id), fields: `${DIGITAL_PUBLICATION_FIELDS},copy` },
        digitalPublicationReadSchema,
        TTL_MS.record,
        ctx,
      );
      const record = envelope.data.find((item) => item.id === id);
      if (!record) return;
      const pubIds =
        typeof record.digital_publication_id === 'number' ? [record.digital_publication_id] : [];
      const { titles, notices } = await loadDigitalPublicationTitles(
        pubIds,
        'artic_read_catalogue_section',
        ctx,
      );
      return {
        section: digitalPublicationMetadata(record, titles),
        body: record.copy,
        parseParts: false,
        license_text: envelope.info.license_text,
        source_citation: SOURCE_CITATIONS.digital_publications,
        notices,
      };
    }
    case 'articles': {
      const envelope = await getAicService().client.request(
        '/articles',
        { ids: String(id), fields: `${ARTICLE_FIELDS},copy` },
        plainReadSchema,
        TTL_MS.record,
        ctx,
      );
      const record = envelope.data.find((item) => item.id === id);
      if (!record) return;
      return {
        section: articleMetadata(record),
        body: record.copy,
        parseParts: false,
        license_text: envelope.info.license_text,
        source_citation: SOURCE_CITATIONS.articles,
        notices: [],
      };
    }
    case 'press_releases': {
      const envelope = await getAicService().client.request(
        '/press-releases',
        { ids: String(id), fields: `${PRESS_RELEASE_FIELDS},copy` },
        plainReadSchema,
        TTL_MS.record,
        ctx,
      );
      const record = envelope.data.find((item) => item.id === id);
      if (!record) return;
      return {
        section: pressReleaseMetadata(record),
        body: record.copy,
        parseParts: false,
        license_text: envelope.info.license_text,
        source_citation: SOURCE_CITATIONS.press_releases,
        notices: [],
      };
    }
    default: {
      const exhaustive: never = source;
      throw new Error(`Unsupported catalogue source: ${String(exhaustive)}`);
    }
  }
}
