/**
 * @fileoverview Art Institute collection queries and record normalization.
 * @module services/aic/aic-service
 */

import type { Context, z } from '@cyanheads/mcp-ts-core';
import { isRecord } from '@cyanheads/mcp-ts-core/utils';
import {
  AicClient,
  type AicServiceOptions,
  POST_BODY_LIMIT,
  searchJson,
  TTL_MS,
} from './aic-client.js';
import { boolQuery, rankingParam, simpleQuery } from './aic-query.js';
import {
  artistCreditPattern,
  artistMatchText,
  artworkWebUrl,
  buildImage,
  DISPLAY_WIDTH,
  definedOnly,
  htmlField,
  httpUrl,
  iiifBaseUrl,
  iiifImageId,
  iiifImageLinks,
  iiifImageUrl,
  integerList,
  manifestUrl,
  nonEmpty,
  pageWindow,
  plausibleYear,
  sourceWidth,
  stringList,
  VOCABULARY_FIELDS,
  VOCABULARY_FILTERS,
  vocabularyFilterClause,
  YEAR_MAX,
  YEAR_MIN,
} from './aic-text.js';
import type {
  Agent,
  ArtistWorkStats,
  ArtworkDetail,
  ArtworkFacets,
  ArtworkSection,
  ArtworkSummary,
  AudioGuideStop,
  Exhibition,
  FacetAggregations,
  FacetName,
  ImageWidth,
  PublicationSection,
  RawAgent,
  RawArtwork,
  RawEnvelope,
  RawExhibition,
  RawImage,
  RawMediaAsset,
  RawMobileSound,
  RawSection,
  RelatedMedia,
  SampleWork,
} from './types.js';
import {
  ArtistWorkStatsSchema,
  artworkSearchSchema,
  IntIdListingSchema,
  PagedSearchSchema,
  StringIdListingSchema,
  VocabularySchema,
} from './types.js';

/**
 * The longest a load of the records an artwork links to waits for a request slot. Below the
 * deadline a main request waits out, so a full queue drops these loads first; above the pacer's
 * base cooldown, so a linked request can wait through one 10-second pause.
 */
export const LINKED_LOAD_MAX_WAIT_MS = 12_000;
/**
 * A full 10-second cooldown sheds queued widths before linked records. Widths already in
 * flight can still arrive; an alternate whose width did not load keeps its 843 px url.
 */
const IMAGE_WIDTHS_MAX_WAIT_MS = 9_000;

const ARTWORK_SEARCH_FIELDS = [
  'id',
  'title',
  'main_reference_number',
  'fiscal_year',
  'artist_display',
  'artist_id',
  'publishing_verification_level',
  'date_display',
  'date_start',
  'date_end',
  'medium_display',
  'dimensions',
  'artwork_type_title',
  'department_title',
  'place_of_origin',
  'is_public_domain',
  'is_on_view',
  'gallery_title',
  'image_id',
  'thumbnail',
].join(',');

const ARTWORK_DETAIL_FIELDS = [
  'id',
  'title',
  'alt_titles',
  'main_reference_number',
  'fiscal_year',
  'artist_display',
  'artist_id',
  'artist_ids',
  'artist_titles',
  'publishing_verification_level',
  'date_display',
  'date_start',
  'date_end',
  'date_qualifier_title',
  'place_of_origin',
  'medium_display',
  'dimensions',
  'inscriptions',
  'credit_line',
  'copyright_notice',
  'edition',
  'artwork_type_title',
  'department_title',
  'classification_title',
  'style_title',
  'style_titles',
  'subject_titles',
  'material_titles',
  'technique_titles',
  'theme_titles',
  'is_public_domain',
  'is_on_view',
  'gallery_title',
  'on_loan_display',
  'image_id',
  'alt_image_ids',
  'thumbnail',
  'sound_ids',
  'section_ids',
  'text_ids',
];

/** Upstream fields each opt-in section adds, in canonical section order. */
const SECTION_FIELDS: Record<ArtworkSection, readonly string[]> = {
  description: ['description', 'short_description'],
  provenance: ['provenance_text'],
  exhibition_history: ['exhibition_history'],
  publication_history: ['publication_history'],
  catalogue: ['catalogue_display'],
};

const AGENT_FIELDS =
  'id,title,sort_title,alt_titles,is_artist,agent_type_title,birth_date,death_date,description,ulan_id';

const exhibitionFields = (includeTitles: boolean) =>
  `id,title,status,aic_start_at,aic_end_at,gallery_id,gallery_title,short_description,web_url,image_id,image_url,artwork_ids${includeTitles ? ',artwork_titles' : ''},artist_ids,is_featured,document_ids`;

const MOBILE_SOUND_FIELDS = 'id,title,web_url,transcript';

/** `/sounds` and `/texts` assets; `content` is the asset URL. */
const MEDIA_FIELDS = 'id,title,type,content';

/** `/images` records: only the source width, which sizes the constructed IIIF URLs. */
const IMAGE_FIELDS = 'id,width';

/** Never a section's `content`: HTML of up to 271,554 characters on the longest one measured. */
const PUBLICATION_SECTION_FIELDS = 'id,title,web_url,publication_title';

const FACET_SIZE = 15;

// --- Public parameter and result shapes ---------------------------------------

export type ArtworkSort = 'relevance' | 'date_asc' | 'date_desc' | 'acquired_desc' | 'acquired_asc';
export type ArtworkSortApplied = ArtworkSort | 'popularity';

export interface ArtworkSearchParams {
  /** Earliest acquisition fiscal year (`fiscal_year`), inclusive. */
  acquired_from?: number | undefined;
  /** Latest acquisition fiscal year (`fiscal_year`), inclusive. */
  acquired_to?: number | undefined;
  /** Presence of the museum's acquisition fiscal year. */
  acquisition_year?: 'recorded' | 'unrecorded' | undefined;
  artist?: string | undefined;
  artist_id?: number | undefined;
  artwork_type?: string | undefined;
  classification?: string | undefined;
  department?: string | undefined;
  exhibition_text?: string | undefined;
  facets?: readonly FacetName[] | undefined;
  gallery?: string | undefined;
  /** A primary or alternate image (`image_id` or `alt_image_ids`). */
  has_image: boolean;
  /** At least one linked sound recording (`sound_ids`). */
  has_sound: boolean;
  /** Minimum height in whole cm (`dimensions_detail.height`, or `diameter` when height is absent). */
  height_from?: number | undefined;
  /** Maximum height in whole cm (`dimensions_detail.height`, or `diameter` when height is absent). */
  height_to?: number | undefined;
  limit: number;
  material?: string | undefined;
  on_view_only: boolean;
  page: number;
  place_of_origin?: string | undefined;
  /** Whether the record carries provenance text (`recorded`) or none (`unrecorded`). */
  provenance?: 'recorded' | 'unrecorded' | undefined;
  provenance_text?: string | undefined;
  public_domain_only: boolean;
  publishing_level?: readonly string[] | undefined;
  query?: string | undefined;
  sort: ArtworkSort;
  style?: string | undefined;
  subject?: string | undefined;
  technique?: string | undefined;
  theme?: string | undefined;
  /** Minimum width in whole cm (`dimensions_detail.width`, or `diameter` when width is absent). */
  width_from?: number | undefined;
  /** Maximum width in whole cm (`dimensions_detail.width`, or `diameter` when width is absent). */
  width_to?: number | undefined;
  year_from?: number | undefined;
  year_to?: number | undefined;
}

export interface ArtworkSearchResult {
  artworks: ArtworkSummary[];
  facets?: ArtworkFacets;
  license_text: string;
  sort_applied: ArtworkSortApplied;
  total: number;
}

/** One artwork from the `ids=` batch route, with the ids of the records it links to. */
export interface ArtworkBatchEntry {
  /** `/images` uuids of the alternate images, in the order of `detail.alt_images`. */
  alt_image_ids: string[];
  /** The record; its `alt_images` are built without a width, as for a source 843 px or wider. */
  detail: ArtworkDetail;
  /** `/sections` ids; some pass 2^32. */
  section_ids: number[];
  /** `/sounds` uuids. */
  sound_ids: string[];
  /** `/texts` uuids. */
  text_ids: string[];
}

export interface ArtworkBatchResult {
  /** Found records, in request order. */
  entries: ArtworkBatchEntry[];
  /** The IIIF base every image URL of the batch is built on. */
  iiif_url: string;
  license_text: string;
  /** Requested ids the API did not return, in request order. */
  missing_ids: number[];
}

export interface SoundBatchResult {
  license_text: string;
  /** Found sound assets with a content URL, in request order. */
  sounds: RelatedMedia[];
}

export interface SectionBatchResult {
  /** Terms for the sections, which are not CC0. */
  license_text: string;
  /** Found publication sections with a web page, in request order. */
  sections: PublicationSection[];
}

export interface TextBatchResult {
  license_text: string;
  /** Found text assets with a content URL, in request order. */
  texts: RelatedMedia[];
}

export interface ImageWidthBatchResult {
  /** Found images with a usable width, in request order. */
  images: ImageWidth[];
  license_text: string;
}

export interface AgentSearchParams {
  artists_only: boolean;
  born_from?: number | undefined;
  born_to?: number | undefined;
  limit: number;
  page: number;
  query: string;
}

export interface AgentSearchResult {
  agents: Agent[];
  license_text: string;
  total: number;
}

export interface AgentBatchResult {
  /** Found agents, in request order. */
  agents: Agent[];
  license_text: string;
  missing_ids: number[];
}

export type ExhibitionWhen = 'any' | 'current' | 'upcoming' | 'past';
export type ExhibitionSort = 'relevance' | 'start_desc' | 'start_asc';

export interface ExhibitionSearchParams {
  artist_id?: number | undefined;
  artwork_id?: number | undefined;
  date_from?: string | undefined;
  date_to?: string | undefined;
  include_artwork_titles?: boolean | undefined;
  limit: number;
  page: number;
  query?: string | undefined;
  /** `relevance` without `query` sorts as `start_desc`. */
  sort: ExhibitionSort;
  when: ExhibitionWhen;
}

export interface ExhibitionSearchResult {
  /** Cleaned, deduplicated candidate `/texts` asset ids per exhibition id, in museum order. */
  document_ids: Map<number, string[]>;
  exhibitions: Exhibition[];
  license_text: string;
  sort_applied: ExhibitionSort;
  total: number;
}

export interface AudioGuideSearchParams {
  limit: number;
  page: number;
  query: string;
}

export interface AudioGuideSearchResult {
  license_text: string;
  stops: AudioGuideStop[];
  total: number;
}

/**
 * Values one vocabulary aggregation asks for, and so the most `artic_lookup_vocabulary` serves in
 * one call. Well above the largest vocabulary, so every list arrives whole.
 */
export const VOCABULARY_MAX = 10_000;

export interface AggregateOptions {
  /** Lucene regex the bucket keys must match. */
  include?: string | undefined;
  /** Count over public-domain artworks only. */
  public_domain_only: boolean;
}

export interface AggregateResult {
  buckets: { doc_count: number; key: string }[];
  license_text: string;
  /** Artwork-value pairs outside the returned buckets; above 0 means more values exist. */
  sum_other_doc_count: number;
}

// --- Service ------------------------------------------------------------------

/** Collection lookups and the client shared with catalogue and visit requests. */
export class AicService {
  readonly client: AicClient;

  constructor(options: AicServiceOptions) {
    this.client = new AicClient(options);
  }

  /** Release the shared request queue. */
  dispose(): void {
    this.client.dispose();
  }

  /** Collection search with text, structured filters, optional facet counts, and sorting. */
  async searchArtworks(params: ArtworkSearchParams, ctx: Context): Promise<ArtworkSearchResult> {
    const must = params.query ? [simpleQuery(params.query)] : [];
    const fieldSort = params.sort === 'relevance' ? undefined : fieldSortClauses(params.sort);
    const facets = params.facets ?? [];
    const mustNot = [...(fieldSort?.mustNot ?? [])];
    if (params.provenance === 'unrecorded') mustNot.push(HAS_PROVENANCE);
    if (params.acquisition_year === 'unrecorded') mustNot.push(HAS_FISCAL_YEAR);
    const ranking = fieldSort ? {} : rankingParam(params.query);
    const conditionsFor = (filter: unknown[]) => ({
      ...ranking,
      ...boolQuery(must, filter, mustNot),
    });
    const filters = artworkFilters(params);
    const conditions = conditionsFor(
      params.artist ? [artistFilter(params.artist), ...filters] : filters,
    );
    const options = {
      fields: ARTWORK_SEARCH_FIELDS,
      ...(facets.length > 0 ? { aggs: facetAggregations(facets) } : {}),
    };
    const schema = artworkSearchSchema(facets);
    const search = (body: Record<string, unknown>) =>
      this.client.search('/artworks/search', body, schema, TTL_MS.search, ctx);
    const overLimit = (value: Record<string, unknown>) =>
      Buffer.byteLength(searchJson(value)) >= POST_BODY_LIMIT;
    /**
     * Even without the artist, expanded vocabulary patterns can exceed the POST
     * limit. Count a superset that fits, removing only whole AND conditions.
     * Only zero proves the answer. Never return a broader positive result.
     */
    let broader: z.infer<typeof schema> | undefined;
    if (overLimit(conditions)) {
      const reduced = filters.slice();
      while (reduced.length && overLimit(conditionsFor(reduced))) reduced.pop();
      broader = await search({ ...conditionsFor(reduced), page: 1, limit: 0, ...options });
    }
    const envelope =
      broader?.pagination.total === 0
        ? broader
        : await search({
            ...conditions,
            ...(fieldSort ? { sort: fieldSort.sort } : {}),
            ...pageWindow(params.page, params.limit).request,
            ...options,
          });
    const iiifUrl = iiifBase(envelope);
    let sortApplied: ArtworkSortApplied = params.sort;
    if (!fieldSort) sortApplied = params.query ? 'relevance' : 'popularity';
    return {
      artworks: envelope.data.map((raw) => toArtworkSummary(raw, iiifUrl)),
      ...(facets.length > 0 ? { facets: parseFacets(envelope.aggregations, facets) } : {}),
      license_text: licenseText(envelope),
      sort_applied: sortApplied,
      total: envelope.pagination.total,
    };
  }

  /** Full records for up to a page of artwork ids, in request order with the misses listed. */
  async getArtworks(
    ids: readonly number[],
    sections: readonly ArtworkSection[],
    ctx: Context,
  ): Promise<ArtworkBatchResult> {
    const fields = [
      ...ARTWORK_DETAIL_FIELDS,
      ...(Object.keys(SECTION_FIELDS) as ArtworkSection[])
        .filter((section) => sections.includes(section))
        .flatMap((section) => SECTION_FIELDS[section]),
    ].join(',');
    const batch = await this.client.getByIds('/artworks', ids, fields, ctx);
    const iiifUrl = iiifBase(batch.envelope);
    return {
      entries: batch.found.map((raw) => ({
        alt_image_ids: altImageIds(raw),
        detail: toArtworkDetail(raw, iiifUrl),
        section_ids: integerList(raw.section_ids).filter(Number.isSafeInteger),
        sound_ids: stringList(raw.sound_ids),
        text_ids: stringList(raw.text_ids),
      })),
      iiif_url: iiifUrl,
      license_text: licenseText(batch.envelope),
      missing_ids: batch.missing_ids,
    };
  }

  /**
   * `/sounds` multimedia assets for up to 100 uuids (the search page maximum), reordered to
   * request order; unknown uuids are dropped. A `terms` search on `id` rather than the `ids=`
   * listing: the firewall's GET limit stops `ids=` at 51 uuids, and a search posts past it.
   */
  async getSounds(ids: readonly string[], ctx: Context): Promise<SoundBatchResult> {
    const { items, license_text } = await this.#searchByIds(
      '/sounds/search',
      ids,
      MEDIA_FIELDS,
      StringIdListingSchema,
      toRelatedMedia,
      ctx,
    );
    return { license_text, sounds: items };
  }

  /**
   * Links to `/sections` records (entries of the museum's online scholarly catalogues and its other
   * publications) for up to 100 ids, reordered to request order; unknown ids and sections without
   * a web page are dropped.
   */
  async getSections(ids: readonly number[], ctx: Context): Promise<SectionBatchResult> {
    const { items, license_text } = await this.#searchByIds(
      '/sections/search',
      ids,
      PUBLICATION_SECTION_FIELDS,
      IntIdListingSchema,
      toPublicationSection,
      ctx,
    );
    return { license_text, sections: items };
  }

  /** `/texts` assets (text documents) for up to 100 uuids, reordered to request order; unknown uuids are dropped. */
  async getTexts(ids: readonly string[], ctx: Context): Promise<TextBatchResult> {
    const { items, license_text } = await this.#searchByIds(
      '/texts/search',
      ids,
      MEDIA_FIELDS,
      StringIdListingSchema,
      toRelatedMedia,
      ctx,
    );
    return { license_text, texts: items };
  }

  /**
   * Source widths of up to 100 `/images` uuids, reordered to request order; unknown uuids and
   * images without a usable width are dropped. The artwork records carry no alternate's width.
   */
  async getImageWidths(ids: readonly string[], ctx: Context): Promise<ImageWidthBatchResult> {
    const { items, license_text } = await this.#searchByIds(
      '/images/search',
      ids,
      IMAGE_FIELDS,
      StringIdListingSchema,
      toImageWidth,
      ctx,
      IMAGE_WIDTHS_MAX_WAIT_MS,
    );
    return { images: items, license_text };
  }

  /** Agent names must match all search words except common English words the index ignores. */
  async searchAgents(params: AgentSearchParams, ctx: Context): Promise<AgentSearchResult> {
    const filter: unknown[] = [];
    if (params.artists_only) filter.push({ term: { is_artist: true } });
    if (params.born_from !== undefined || params.born_to !== undefined) {
      filter.push({
        range: {
          birth_date: definedOnly({ gte: params.born_from, lte: params.born_to }),
        },
      });
    }
    const body = {
      ...rankingParam(params.query),
      ...boolQuery([simpleQuery(params.query, ['title', 'alt_titles', 'sort_title'])], filter),
      ...pageWindow(params.page, params.limit).request,
      fields: AGENT_FIELDS,
    };
    const envelope = await this.client.search(
      '/agents/search',
      body,
      PagedSearchSchema,
      TTL_MS.search,
      ctx,
    );
    return {
      agents: envelope.data.map(toAgent),
      license_text: licenseText(envelope),
      total: envelope.pagination.total,
    };
  }

  /** Agents by id, in request order; unknown ids are listed as missing. */
  async getAgents(ids: readonly number[], ctx: Context): Promise<AgentBatchResult> {
    const batch = await this.client.getByIds('/agents', ids, AGENT_FIELDS, ctx);
    return {
      agents: batch.found.map(toAgent),
      license_text: licenseText(batch.envelope),
      missing_ids: batch.missing_ids,
    };
  }

  /**
   * How many artworks credit each agent and up to three of their works, the
   * museum's boosted highlights first, from one aggregation. Every requested id
   * gets an entry; an agent with no works counts 0.
   */
  async artistWorkStats(
    ids: readonly number[],
    ctx: Context,
  ): Promise<Map<number, ArtistWorkStats>> {
    const body = {
      limit: 0,
      query: { bool: { filter: [{ terms: { artist_ids: ids } }] } },
      aggs: {
        by_artist: {
          terms: { field: 'artist_ids', include: ids, size: ids.length },
          aggs: {
            works: {
              top_hits: {
                size: 3,
                sort: [{ is_boosted: { order: 'desc' } }],
                _source: ['id', 'title', 'date_display'],
              },
            },
          },
        },
      },
    };
    const envelope = await this.client.search(
      '/artworks/search',
      body,
      ArtistWorkStatsSchema,
      TTL_MS.search,
      ctx,
    );
    const stats = new Map<number, ArtistWorkStats>(
      ids.map((id) => [id, { artwork_count: 0, sample_works: [] }]),
    );
    for (const bucket of envelope.aggregations.by_artist.buckets) {
      const id = Number(bucket.key);
      if (!stats.has(id)) continue;
      stats.set(id, {
        artwork_count: bucket.doc_count,
        sample_works: bucket.works.hits.hits.flatMap(({ _source }) => toSampleWork(_source)),
      });
    }
    return stats;
  }

  /** Exhibition search by text, currency (`when`), and an overlapping date window. */
  async searchExhibitions(
    params: ExhibitionSearchParams,
    ctx: Context,
  ): Promise<ExhibitionSearchResult> {
    const relevance = params.sort === 'relevance' && params.query !== undefined;
    const includeTitles = params.include_artwork_titles === true;
    const must = params.query ? [simpleQuery(params.query)] : [];
    const filter: unknown[] = [...whenFilters(params.when)];
    if (params.date_from) filter.push(runEndsFrom(params.date_from));
    if (params.date_to) filter.push(runStartsBy(params.date_to));
    if (params.artwork_id !== undefined) filter.push({ term: { artwork_ids: params.artwork_id } });
    if (params.artist_id !== undefined) filter.push({ term: { artist_ids: params.artist_id } });
    const sortApplied: ExhibitionSort = relevance
      ? 'relevance'
      : params.sort === 'start_asc'
        ? 'start_asc'
        : 'start_desc';
    const body = {
      ...(relevance ? rankingParam(params.query) : {}),
      ...boolQuery(must, filter),
      ...(relevance
        ? {}
        : { sort: [{ aic_start_at: { order: sortApplied === 'start_asc' ? 'asc' : 'desc' } }] }),
      ...pageWindow(params.page, params.limit).request,
      fields: exhibitionFields(includeTitles),
    };
    const envelope = await this.client.search(
      '/exhibitions/search',
      body,
      PagedSearchSchema,
      TTL_MS.search,
      ctx,
    );
    const iiifUrl = iiifBase(envelope);
    return {
      document_ids: new Map(
        envelope.data.map((raw) => [raw.id, [...new Set(stringList(raw.document_ids))]]),
      ),
      exhibitions: envelope.data.map((raw) => toExhibition(raw, iiifUrl, includeTitles)),
      license_text: licenseText(envelope),
      sort_applied: sortApplied,
      total: envelope.pagination.total,
    };
  }

  /** Search audio-guide stops with common English words removed from the required terms. */
  async searchMobileSounds(
    params: AudioGuideSearchParams,
    ctx: Context,
  ): Promise<AudioGuideSearchResult> {
    const body = {
      ...rankingParam(params.query),
      ...boolQuery([simpleQuery(params.query)], []),
      ...pageWindow(params.page, params.limit).request,
      fields: MOBILE_SOUND_FIELDS,
    };
    const envelope = await this.client.search(
      '/mobile-sounds/search',
      body,
      PagedSearchSchema,
      TTL_MS.search,
      ctx,
    );
    return {
      license_text: licenseText(envelope),
      stops: envelope.data.map(toAudioGuideStop),
      total: envelope.pagination.total,
    };
  }

  /**
   * Every value of one artwork keyword field, up to `VOCABULARY_MAX`, with artwork counts: most
   * common first, tied counts by value. One request serves every page a caller slices from the
   * list, since the size never varies and the cache keys on the field, include, and public-domain
   * filter.
   */
  async aggregate(
    field: (typeof VOCABULARY_FIELDS)[keyof typeof VOCABULARY_FIELDS],
    options: AggregateOptions,
    ctx: Context,
  ): Promise<AggregateResult> {
    const body = {
      limit: 0,
      ...(options.public_domain_only
        ? { query: { bool: { filter: [{ term: { is_public_domain: true } }] } } }
        : {}),
      aggs: {
        v: {
          terms: {
            field,
            size: VOCABULARY_MAX,
            ...(options.include ? { include: options.include } : {}),
          },
        },
      },
    };
    const envelope = await this.client.search(
      '/artworks/search',
      body,
      VocabularySchema,
      TTL_MS.vocabulary,
      ctx,
    );
    const aggregation = envelope.aggregations.v;
    return {
      buckets: aggregation.buckets.map((bucket) => ({
        key: String(bucket.key),
        doc_count: bucket.doc_count,
      })),
      license_text: licenseText(envelope),
      sum_other_doc_count: aggregation.sum_other_doc_count,
    };
  }

  /**
   * One search for the records of `path` whose `id` is among `ids` (at most 100, the page maximum),
   * which an artwork links to. `items` comes back in `ids` order, without the ids the API does not
   * have and the records `normalize` rejects. It waits at most `maxWaitMs` for a request slot.
   */
  async #searchByIds<Id extends number | string, Item extends { id: Id }>(
    path: string,
    ids: readonly Id[],
    fields: string,
    schema: z.ZodType<RawEnvelope & { data: { id: Id }[] }>,
    normalize: (raw: { id: Id }) => Item | undefined,
    ctx: Context,
    maxWaitMs = LINKED_LOAD_MAX_WAIT_MS,
  ): Promise<{ items: Item[]; license_text: string }> {
    const envelope = await this.client.search(
      path,
      { ...boolQuery([], [{ terms: { id: ids } }]), limit: ids.length, fields },
      schema,
      TTL_MS.record,
      ctx,
      { maxWaitMs, priority: 'secondary' },
    );
    const byId = new Map<Id, Item>();
    for (const raw of envelope.data) {
      const item = normalize(raw);
      if (item) byId.set(item.id, item);
    }
    return {
      items: ids.flatMap((id) => byId.get(id) ?? []),
      license_text: licenseText(envelope),
    };
  }
}

/** The upstream field and direction behind each artwork field sort. */
const FIELD_SORTS = {
  date_asc: { field: 'date_start', order: 'asc' },
  date_desc: { field: 'date_start', order: 'desc' },
  acquired_desc: { field: 'fiscal_year', order: 'desc' },
  acquired_asc: { field: 'fiscal_year', order: 'asc' },
} as const satisfies Record<
  Exclude<ArtworkSort, 'relevance'>,
  { field: string; order: 'asc' | 'desc' }
>;

/**
 * The sort clause for an artwork field sort, plus what it excludes. Works
 * missing the field sort last in either order, so sorting never filters. Date
 * sorts also leave out placeholder start years, which would otherwise lead the
 * order (Design Decision 18).
 */
function fieldSortClauses(sort: Exclude<ArtworkSort, 'relevance'>): {
  mustNot: unknown[];
  sort: unknown[];
} {
  const { field, order } = FIELD_SORTS[sort];
  return {
    sort: [{ [field]: { order, missing: '_last' } }],
    mustNot:
      field === 'date_start'
        ? [{ range: { date_start: { lt: YEAR_MIN } } }, { range: { date_start: { gt: YEAR_MAX } } }]
        : [],
  };
}

/** The record carries provenance text: every record that has the field holds text (Design Decision 47). */
const HAS_PROVENANCE = { exists: { field: 'provenance_text' } };
const HAS_FISCAL_YEAR = { exists: { field: 'fiscal_year' } };
/**
 * A primary image, an alternate image, or both: some works carry only alternates
 * (Design Decision 26). A bool holding only `should` clauses needs one to match.
 */
const HAS_IMAGE = {
  bool: { should: [{ exists: { field: 'image_id' } }, { exists: { field: 'alt_image_ids' } }] },
};
/** At least one linked `/sounds` recording. */
const HAS_SOUND = { exists: { field: 'sound_ids' } };

/** A single required condition, even when a credit can match in two ways. */
function artistFilter(artist: string) {
  const match = {
    match: { artist_titles: { query: artistMatchText(artist), operator: 'and' } },
  };
  const value = artistCreditPattern(artist);
  if (!value) return match;
  const credit = { regexp: { 'artist_titles.keyword': { value, case_insensitive: true } } };
  return { bool: { should: [match, credit] } };
}

/**
 * One `dimensions_detail` axis filter: matches when any measurement's `field`
 * falls in `bounds`, or when `field` is absent on the work and a `diameter`
 * falls in `bounds`. Both bounds stay in one `range` because
 * `dimensions_detail` is a non-nested object array, where separate ranges
 * could satisfy `gte` and `lte` from different measurements.
 */
function dimensionFilter(
  axis: 'height' | 'width',
  from: number | undefined,
  to: number | undefined,
) {
  const field = `dimensions_detail.${axis}`;
  const bounds = definedOnly({ gte: from, lte: to });
  return {
    bool: {
      should: [
        { range: { [field]: bounds } },
        {
          bool: {
            must: [{ range: { 'dimensions_detail.diameter': bounds } }],
            must_not: [{ exists: { field } }],
          },
        },
      ],
      minimum_should_match: 1,
    },
  };
}

/** Required clauses besides the artist name. Missing fields are handled in must_not. */
function artworkFilters(params: ArtworkSearchParams): unknown[] {
  const filter: unknown[] = [];
  if (params.artist_id !== undefined) filter.push({ term: { artist_ids: params.artist_id } });
  for (const name of VOCABULARY_FILTERS) {
    const value = params[name];
    if (value) filter.push(vocabularyFilterClause(name, value));
  }
  if (params.year_from !== undefined || params.year_to !== undefined) {
    if (params.year_from !== undefined) {
      filter.push({ range: { date_end: { gte: params.year_from } } });
    }
    if (params.year_to !== undefined) {
      filter.push({ range: { date_start: { lte: params.year_to } } });
    }
    // Keep placeholder-year records from overlapping every range.
    filter.push({ range: { date_start: { gte: YEAR_MIN } } });
    filter.push({ range: { date_end: { lte: YEAR_MAX } } });
  }
  if (params.acquired_from !== undefined || params.acquired_to !== undefined) {
    // Works with no recorded fiscal year never match; the tool's notice says so.
    filter.push({
      range: { fiscal_year: definedOnly({ gte: params.acquired_from, lte: params.acquired_to }) },
    });
  }
  if (params.height_from !== undefined || params.height_to !== undefined) {
    filter.push(dimensionFilter('height', params.height_from, params.height_to));
  }
  if (params.width_from !== undefined || params.width_to !== undefined) {
    filter.push(dimensionFilter('width', params.width_from, params.width_to));
  }
  // A negative-only text query also matches records without the searched field.
  if (params.provenance === 'recorded' || params.provenance_text) filter.push(HAS_PROVENANCE);
  if (params.provenance_text) filter.push(simpleQuery(params.provenance_text, ['provenance_text']));
  if (params.exhibition_text) {
    filter.push(
      { exists: { field: 'exhibition_history' } },
      simpleQuery(params.exhibition_text, ['exhibition_history']),
    );
  }
  if (params.publishing_level) {
    filter.push({ terms: { publishing_verification_level: params.publishing_level } });
  }
  if (params.acquisition_year === 'recorded') filter.push(HAS_FISCAL_YEAR);
  if (params.public_domain_only) filter.push({ term: { is_public_domain: true } });
  if (params.on_view_only) filter.push({ term: { is_on_view: true } });
  if (params.has_image) filter.push(HAS_IMAGE);
  if (params.has_sound) filter.push(HAS_SOUND);
  return filter;
}

function facetAggregations(facets: readonly FacetName[]): Record<string, unknown> {
  return Object.fromEntries(
    facets.map((name) => [
      name,
      name === 'artist'
        ? {
            terms: { field: 'artist_ids', size: FACET_SIZE },
            aggs: { label: { top_hits: { size: 1, _source: ['artist_ids', 'artist_titles'] } } },
          }
        : { terms: { field: VOCABULARY_FIELDS[name], size: FACET_SIZE } },
    ]),
  );
}

/**
 * Exhibition runs. A missing date is unrecorded, never a run that did not happen. Where
 * `aic_end_at` is missing, `status` decides: no `Closed` record opens or closes after today,
 * while `Confirmed` also labels shows that closed long ago, so it is read only here. A `Closed`
 * show with no closing date ran on its opening date alone; one not marked `Closed` runs on from
 * its opening; a show with only a closing date ran on that date alone. Requests keep `now` date
 * math so cached URLs stay stable. A bool holding only `should` clauses needs one to match.
 */
const HAS_START = { exists: { field: 'aic_start_at' } };
const HAS_END = { exists: { field: 'aic_end_at' } };
const CLOSED = { term: { status: 'Closed' } };
/** No recorded closing date and not marked Closed: the run goes on from its opening. */
const RUNS_ON = { bool: { filter: [HAS_START], must_not: [HAS_END, CLOSED] } };

function whenFilters(when: ExhibitionWhen): unknown[] {
  switch (when) {
    case 'current':
      return [
        { range: { aic_start_at: { lte: 'now' } } },
        { bool: { should: [{ range: { aic_end_at: { gte: 'now' } } }, RUNS_ON] } },
      ];
    case 'upcoming':
      return [{ range: { aic_start_at: { gt: 'now' } } }];
    case 'past':
      return [
        {
          bool: {
            should: [
              { range: { aic_end_at: { lt: 'now' } } },
              { bool: { filter: [CLOSED], must_not: [HAS_END] } },
            ],
          },
        },
      ];
    case 'any':
      return [];
  }
}

/** The `date_from` side of the overlap window: the run ends on or after `date`. */
function runEndsFrom(date: string): unknown {
  return {
    bool: {
      should: [
        { range: { aic_end_at: { gte: date } } },
        { bool: { filter: [{ range: { aic_start_at: { gte: date } } }], must_not: [HAS_END] } },
        RUNS_ON,
      ],
    },
  };
}

/** The `date_to` side of the overlap window: the run starts on or before `date`. */
function runStartsBy(date: string): unknown {
  return {
    bool: {
      should: [
        { range: { aic_start_at: { lte: date } } },
        { bool: { filter: [{ range: { aic_end_at: { lte: date } } }], must_not: [HAS_START] } },
      ],
    },
  };
}

// --- Envelope readers ----------------------------------------------------------

function licenseText(envelope: RawEnvelope): string {
  return nonEmpty(isRecord(envelope.info) ? envelope.info.license_text : undefined) ?? '';
}

function iiifBase(envelope: RawEnvelope): string {
  return iiifBaseUrl(isRecord(envelope.config) ? envelope.config.iiif_url : undefined);
}

// --- Normalization -------------------------------------------------------------

function toArtworkSummary(raw: RawArtwork, iiifUrl: string): ArtworkSummary {
  const isPublicDomain = raw.is_public_domain === true;
  return {
    id: raw.id,
    title: htmlField(raw.title) ?? '',
    main_reference_number: nonEmpty(raw.main_reference_number) ?? '',
    ...definedOnly({
      acquisition_fiscal_year: plausibleYear(raw.fiscal_year),
      publishing_level: nonEmpty(raw.publishing_verification_level),
      artist_display: nonEmpty(raw.artist_display),
      artist_id: Number.isInteger(raw.artist_id) ? (raw.artist_id as number) : undefined,
      date_display: nonEmpty(raw.date_display),
      date_start: plausibleYear(raw.date_start),
      date_end: plausibleYear(raw.date_end),
      medium: nonEmpty(raw.medium_display),
      dimensions: nonEmpty(raw.dimensions),
      artwork_type: nonEmpty(raw.artwork_type_title),
      department: nonEmpty(raw.department_title),
      place_of_origin: nonEmpty(raw.place_of_origin),
    }),
    is_public_domain: isPublicDomain,
    is_on_view: raw.is_on_view === true,
    ...definedOnly({
      gallery: nonEmpty(raw.gallery_title),
      image: buildImage(iiifUrl, iiifImageId(raw.image_id), isPublicDomain, raw.thumbnail),
    }),
    web_url: artworkWebUrl(raw.id),
  };
}

/** Pair before dropping invalid ids. A missing name must never shift the next credit. */
function artistCredits({ artist_ids: ids, artist_titles: titles }: RawArtwork) {
  const artistIds: number[] = [];
  const names: string[] = [];
  if (!Array.isArray(ids)) return { artistIds, names: undefined };
  const aligned = Array.isArray(titles) && ids.length === titles.length;
  for (const [index, id] of ids.entries()) {
    if (!Number.isInteger(id)) continue;
    artistIds.push(id);
    const name = aligned ? nonEmpty(titles[index]) : undefined;
    if (name !== undefined) names.push(name);
  }
  const complete = names.length > 0 && names.length === artistIds.length;
  return { artistIds, names: complete ? names : undefined };
}

function toArtworkDetail(raw: RawArtwork, iiifUrl: string): ArtworkDetail {
  const summary = toArtworkSummary(raw, iiifUrl);
  const { artistIds, names } = artistCredits(raw);
  const altTitles = stringList(raw.alt_titles).map((title) => htmlField(title) ?? title);
  const altImages = altImageIds(raw).map((imageId) =>
    iiifImageLinks(iiifUrl, imageId, summary.is_public_domain),
  );
  return {
    ...summary,
    ...definedOnly({
      alt_titles: altTitles.length > 0 ? altTitles : undefined,
      artist_names: names,
      date_qualifier: nonEmpty(raw.date_qualifier_title),
      inscriptions: htmlField(raw.inscriptions, 'keep'),
      credit_line: nonEmpty(raw.credit_line),
      copyright_notice: nonEmpty(raw.copyright_notice),
      edition: nonEmpty(raw.edition),
      classification: nonEmpty(raw.classification_title),
      style: nonEmpty(raw.style_title),
      on_loan: htmlField(raw.on_loan_display),
      manifest_url: summary.is_public_domain ? manifestUrl(raw.id) : undefined,
      alt_images: altImages.length > 0 ? altImages : undefined,
      description: htmlField(raw.description),
      short_description: htmlField(raw.short_description),
      provenance: htmlField(raw.provenance_text),
      exhibition_history: htmlField(raw.exhibition_history),
      publication_history: htmlField(raw.publication_history),
      catalogue: htmlField(raw.catalogue_display),
    }),
    artist_ids: artistIds,
    styles: stringList(raw.style_titles),
    subjects: stringList(raw.subject_titles),
    materials: stringList(raw.material_titles),
    techniques: stringList(raw.technique_titles),
    themes: stringList(raw.theme_titles),
  };
}

/** The record's uuid-shaped alternate image ids, in record order; anything else builds no URL. */
function altImageIds(raw: RawArtwork): string[] {
  return stringList(raw.alt_image_ids).flatMap((value) => iiifImageId(value) ?? []);
}

/** An image's width; one without a usable width is dropped, so its width stays unknown. */
function toImageWidth(raw: RawImage): ImageWidth | undefined {
  const width = sourceWidth(raw.width);
  return width === undefined ? undefined : { id: raw.id, width };
}

function toRelatedMedia(raw: RawMediaAsset): RelatedMedia | undefined {
  const url = httpUrl(raw.content);
  if (url === undefined) return;
  return {
    id: raw.id,
    title: htmlField(raw.title) ?? '',
    url,
    ...definedOnly({ type: nonEmpty(raw.type) }),
  };
}

/** A section's link; a section without a web page has nothing to link to and is dropped. */
function toPublicationSection(raw: RawSection): PublicationSection | undefined {
  const webUrl = httpUrl(raw.web_url);
  if (webUrl === undefined) return;
  return {
    id: raw.id,
    title: htmlField(raw.title) ?? '',
    publication_title: htmlField(raw.publication_title) ?? '',
    web_url: webUrl,
  };
}

function toAgent(raw: RawAgent): Agent {
  return {
    id: raw.id,
    name: htmlField(raw.title) ?? '',
    ...definedOnly({
      sort_name: nonEmpty(raw.sort_title),
      agent_type: nonEmpty(raw.agent_type_title),
      birth_year: plausibleYear(raw.birth_date),
      death_year: plausibleYear(raw.death_date),
      biography: htmlField(raw.description),
      ulan_id:
        typeof raw.ulan_id === 'number' && Number.isSafeInteger(raw.ulan_id) && raw.ulan_id > 0
          ? raw.ulan_id
          : undefined,
    }),
    alt_names: stringList(raw.alt_titles),
    is_artist: raw.is_artist === true,
  };
}

/** A top hit's `_source`, read defensively: one without an integer id is no sample. */
function toSampleWork(source: unknown): SampleWork[] {
  if (!isRecord(source) || !Number.isInteger(source.id)) return [];
  return [
    {
      id: source.id as number,
      title: htmlField(source.title) ?? '',
      ...definedOnly({ date_display: nonEmpty(source.date_display) }),
    },
  ];
}

function toExhibition(raw: RawExhibition, iiifUrl: string, includeTitles: boolean): Exhibition {
  const artworkIds = Array.isArray(raw.artwork_ids) ? raw.artwork_ids : [];
  const titles = includeTitles && Array.isArray(raw.artwork_titles) ? raw.artwork_titles : [];
  const artworks: Exhibition['artworks'] = [];
  // Pair at the raw index so a rejected id cannot shift the following titles.
  for (const [index, id] of artworkIds.entries()) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) continue;
    const title = titles.length === artworkIds.length ? htmlField(titles[index]) : undefined;
    artworks.push(title === undefined ? { id } : { id, title });
  }
  const imageId = iiifImageId(raw.image_id);
  return {
    id: raw.id,
    title: htmlField(raw.title) ?? '',
    ...definedOnly({
      status: nonEmpty(raw.status),
      start: nonEmpty(raw.aic_start_at),
      end: nonEmpty(raw.aic_end_at),
      gallery: nonEmpty(raw.gallery_title),
      summary: htmlField(raw.short_description),
      web_url: httpUrl(raw.web_url),
      image_url: imageId ? iiifImageUrl(iiifUrl, imageId, DISPLAY_WIDTH) : httpUrl(raw.image_url),
      is_featured: typeof raw.is_featured === 'boolean' ? raw.is_featured : undefined,
    }),
    artwork_count: artworks.length,
    artworks,
    artist_ids: integerList(raw.artist_ids),
  };
}

function toAudioGuideStop(raw: RawMobileSound): AudioGuideStop {
  return {
    id: raw.id,
    title: htmlField(raw.title) ?? '',
    ...definedOnly({
      audio_url: httpUrl(raw.web_url),
      transcript: htmlField(raw.transcript),
    }),
  };
}

/**
 * Counts for each requested facet. The response schema requires each requested
 * facet's aggregation; its type cannot name which those are, so each is read
 * as possibly absent, and an absent one is left out rather than read as empty.
 */
function parseFacets(
  aggregations: FacetAggregations | undefined,
  facets: readonly FacetName[],
): ArtworkFacets {
  const out: ArtworkFacets = {};
  for (const name of facets) {
    if (name === 'artist') {
      const artist = aggregations?.artist;
      if (!artist) continue;
      out.artist = artist.buckets.map((bucket) => {
        // Parallel raw credit arrays: validated only after finding the bucket's source index.
        const source = bucket.label.hits.hits[0]?._source;
        const ids = isRecord(source) ? source.artist_ids : undefined;
        const titles = isRecord(source) ? source.artist_titles : undefined;
        const index = Array.isArray(ids) ? ids.indexOf(Number(bucket.key)) : -1;
        const label =
          Array.isArray(ids) && Array.isArray(titles) && ids.length === titles.length && index >= 0
            ? titles[index]
            : undefined;
        return {
          artist_id: Number(bucket.key),
          count: bucket.doc_count,
          ...definedOnly({ name: nonEmpty(label) }),
        };
      });
    } else {
      const aggregation = aggregations?.[name];
      if (!aggregation) continue;
      out[name] = aggregation.buckets.map((bucket) => ({
        value: String(bucket.key),
        count: bucket.doc_count,
      }));
    }
  }
  return out;
}

// --- Init / accessor -----------------------------------------------------------

let _service: AicService | undefined;

/** Construct the process-wide service; called from `createApp({ setup })`. */
export function initAicService(options: AicServiceOptions): void {
  _service = new AicService(options);
}

/** The process-wide service; throws when `initAicService()` has not run. */
export function getAicService(): AicService {
  if (!_service) {
    throw new Error('AicService not initialized — call initAicService() in setup()');
  }
  return _service;
}

/** Dispose the process-wide service's pacer; called from `createApp({ teardown })`. */
export function disposeAicService(): void {
  _service?.dispose();
  _service = undefined;
}
