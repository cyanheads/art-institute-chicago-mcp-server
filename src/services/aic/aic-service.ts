/**
 * @fileoverview Client for the Art Institute of Chicago public API
 * (`api.artic.edu/api/v1`). Builds every query from validated inputs, then sends
 * it through one request boundary: an in-process response cache, one request
 * per URL in flight that concurrent callers share, a process-wide pacer under the
 * anonymous rate limit, a retry loop inside a total deadline, a byte-bounded body
 * read, and status classification tuned to this API's error shapes.
 * @module services/aic/aic-service
 */

import type { Context, z } from '@cyanheads/mcp-ts-core';
import {
  forbidden,
  internalError,
  McpError,
  rateLimited,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  createPacer,
  isRecord,
  logger,
  type Pacer,
  withExtra,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import {
  API_BASE_URL,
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
  inlineText,
  integerList,
  manifestUrl,
  nonEmpty,
  pageWindow,
  plausibleYear,
  rankingText,
  sourceWidth,
  stringList,
  VOCABULARY_FIELDS,
  VOCABULARY_FILTERS,
  vocabularyFilterClause,
  withoutStopWords,
  YEAR_MAX,
  YEAR_MIN,
} from './aic-text.js';
import { ResponseCache } from './response-cache.js';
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
  IntIdListing,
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

/** Bodies past this are abandoned mid-stream; the largest observed is about 1.58 MB. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;
/** Per-attempt network budget, clipped to what remains of the total deadline. */
const ATTEMPT_TIMEOUT_MS = 10_000;
/**
 * The longest a load of the records an artwork links to waits for a request slot. Below the
 * deadline a main request waits out, so a full queue drops these loads first; above the pacer's
 * base cooldown, so a linked request can wait through one 10-second pause.
 */
const LINKED_LOAD_MAX_WAIT_MS = 12_000;
/**
 * A full 10-second cooldown sheds queued widths before linked records. Widths already in
 * flight can still arrive; an alternate whose width did not load keeps its 843 px url.
 */
const IMAGE_WIDTHS_MAX_WAIT_MS = 9_000;
/** The longest query string, without the `?`, the API's edge firewall lets a GET carry. */
const MAX_GET_QUERY_BYTES = 2048;
/** The first body size the museum refuses, measured in UTF-8 bytes. */
const POST_BODY_LIMIT = 8192;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const TTL_MS = { record: 6 * HOUR_MS, search: 15 * MINUTE_MS, vocabulary: 24 * HOUR_MS } as const;

/** The API's own 403 `error` strings for a page past the anonymous search window. */
const WINDOW_ERRORS = new Set(['Invalid limit', 'Invalid number of results']);

const ARTWORK_SEARCH_FIELDS = [
  'id',
  'title',
  'main_reference_number',
  'fiscal_year',
  'artist_display',
  'artist_id',
  'artist_title',
  'date_display',
  'date_start',
  'date_end',
  'medium_display',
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
  `id,title,status,aic_start_at,aic_end_at,gallery_id,gallery_title,short_description,web_url,image_id,image_url,artwork_ids${includeTitles ? ',artwork_titles' : ''},artist_ids,is_featured`;

const MOBILE_SOUND_FIELDS = 'id,title,web_url,transcript';

/** `/sounds` and `/texts` assets; `content` is the asset URL. */
const MEDIA_FIELDS = 'id,title,type,content';

/** `/images` records: only the source width, which sizes the constructed IIIF URLs. */
const IMAGE_FIELDS = 'id,width';

/** Never a section's `content`: HTML of up to 271,554 characters on the longest one measured. */
const PUBLICATION_SECTION_FIELDS = 'id,title,web_url,publication_title';

const FACET_SIZE = 15;

// --- Public parameter and result shapes ---------------------------------------

/** Fetch-compatible function the service sends requests through. */
export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export interface AicServiceOptions {
  /** Contact named in the `AIC-User-Agent` header (an email or URL). */
  contact: string;
  /** Request function; tests inject a fake. Defaults to the global `fetch`. */
  fetch?: FetchFn;
  /** Clock for cache expiry; tests inject a fake. Defaults to `Date.now`. */
  now?: () => number;
  /** Outbound pacer; tests inject an unlimited one. Built from `requestsPerMinute` when absent. */
  pacer?: Pacer;
  /** Pacer budget when no `pacer` is supplied. Default 50. */
  requestsPerMinute?: number;
  retry?: { baseDelayMs?: number; deadlineMs?: number; maxRetries?: number };
  /** Server version named in the `AIC-User-Agent` header. */
  version: string;
}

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
  facets?: readonly FacetName[] | undefined;
  gallery?: string | undefined;
  /** A primary or alternate image (`image_id` or `alt_image_ids`). */
  has_image: boolean;
  /** At least one linked sound recording (`sound_ids`). */
  has_sound: boolean;
  limit: number;
  material?: string | undefined;
  on_view_only: boolean;
  page: number;
  place_of_origin?: string | undefined;
  /** Whether the record carries provenance text (`recorded`) or none (`unrecorded`). */
  provenance?: 'recorded' | 'unrecorded' | undefined;
  public_domain_only: boolean;
  query?: string | undefined;
  sort: ArtworkSort;
  style?: string | undefined;
  subject?: string | undefined;
  technique?: string | undefined;
  theme?: string | undefined;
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

interface FetchedBody<T> {
  /** The body as its schema parsed it. */
  body: T;
  bytes: number;
  text: string;
}

/** The schema a request's 2xx body must match, and the path the process log names when it does not. */
interface ExpectedBody<T> {
  path: string;
  schema: z.ZodType<T>;
}

/** How long one request may take, and how long any attempt of it may queue for a slot. */
interface TimeLimits {
  deadlineMs: number;
  maxWaitMs: number;
}

/** A request every concurrent caller of one URL shares until it settles. */
interface InFlight {
  /** Aborted when the last caller waiting on the request leaves. */
  readonly controller: AbortController;
  /** When the request's own deadline passes, in epoch milliseconds. */
  readonly deadlineAt: number;
  readonly href: string;
  readonly path: string;
  /** The body once it is cached and this entry removed, or the classified failure. */
  readonly settled: Promise<FetchedBody<unknown>>;
  waiters: number;
}

export class AicService {
  readonly #cache: ResponseCache;
  readonly #fetch: FetchFn;
  /** Requests in flight by cache key, so a concurrent caller joins one rather than sending its own. */
  readonly #inFlight = new Map<string, InFlight>();
  readonly #pacer: Pacer;
  readonly #retry: { baseDelayMs: number; deadlineMs: number; maxRetries: number };
  readonly #userAgent: string;

  constructor(options: AicServiceOptions) {
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#pacer = options.pacer ?? buildPacer(options.requestsPerMinute ?? 50);
    this.#retry = {
      baseDelayMs: options.retry?.baseDelayMs ?? 1_500,
      deadlineMs: options.retry?.deadlineMs ?? 20_000,
      maxRetries: options.retry?.maxRetries ?? 2,
    };
    this.#cache = new ResponseCache({
      maxEntries: 500,
      maxTotalBytes: 64 * 1024 * 1024,
      maxEntryBytes: 2 * 1024 * 1024,
      now: options.now ?? Date.now,
    });
    this.#userAgent = `art-institute-chicago-mcp-server/${options.version} (${options.contact})`;
  }

  /** Release the pacer's timer and reject queued callers. */
  dispose(): void {
    this.#pacer.dispose();
  }

  /** Collection search with text, structured filters, optional facet counts, and sorting. */
  async searchArtworks(params: ArtworkSearchParams, ctx: Context): Promise<ArtworkSearchResult> {
    const must = params.query ? [simpleQuery(params.query)] : [];
    const fieldSort = params.sort === 'relevance' ? undefined : fieldSortClauses(params.sort);
    const facets = params.facets ?? [];
    const mustNot = [...(fieldSort?.mustNot ?? [])];
    if (params.provenance === 'unrecorded') mustNot.push(HAS_PROVENANCE);
    if (params.acquisition_year === 'unrecorded') mustNot.push(HAS_FISCAL_YEAR);
    const conditions = {
      ...(fieldSort ? {} : rankingParam(params.query)),
      ...boolQuery(must, artworkFilters(params), mustNot),
    };
    /**
     * If the conditions alone overflow, even moving all projection and paging
     * options to the URL cannot fit the extra artist clause. An empty set before
     * applying the name proves that the intersection is empty. A positive count
     * proves nothing, so only the full search can answer in that case.
     */
    if (params.artist && Buffer.byteLength(searchJson(conditions)) >= POST_BODY_LIMIT) {
      const broader = await this.searchArtworks(
        { ...params, artist: undefined, page: 1, limit: 0 },
        ctx,
      );
      if (broader.total === 0) return broader;
    }
    const body = {
      ...conditions,
      ...(fieldSort ? { sort: fieldSort.sort } : {}),
      ...pageWindow(params.page, params.limit).request,
      fields: ARTWORK_SEARCH_FIELDS,
      ...(facets.length > 0 ? { aggs: facetAggregations(facets) } : {}),
    };
    const envelope = await this.#search(
      '/artworks/search',
      body,
      artworkSearchSchema(facets),
      TTL_MS.search,
      ctx,
    );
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
    const batch = await this.#getByIds('/artworks', ids, fields, ctx);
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
    const envelope = await this.#search(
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
    const batch = await this.#getByIds('/agents', ids, AGENT_FIELDS, ctx);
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
    const envelope = await this.#search(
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
    const envelope = await this.#search(
      '/exhibitions/search',
      body,
      PagedSearchSchema,
      TTL_MS.search,
      ctx,
    );
    const iiifUrl = iiifBase(envelope);
    return {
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
    const envelope = await this.#search(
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
    const envelope = await this.#search(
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

  // --- Request boundary -------------------------------------------------------

  /**
   * `GET <path>?params=<minified JSON>`, the API's documented production query
   * form. The edge firewall refuses a GET whose query string passes 2,048 bytes,
   * so a longer search uses POST with the same parameters. Every string
   * value is composed to NFC: the index
   * stores text precomposed and its analysis composes nothing, so decomposed
   * text matches nothing, and text already in NFC is sent unchanged.
   */
  #search<T>(
    path: string,
    body: Record<string, unknown>,
    schema: z.ZodType<T>,
    ttlMs: number,
    ctx: Context,
    limits: Partial<TimeLimits> = {},
  ): Promise<T> {
    const json = searchJson(body);
    const params = { params: json };
    if (queryBytes(params) <= MAX_GET_QUERY_BYTES) {
      return this.#request(path, params, schema, ttlMs, ctx, limits);
    }
    const post = { url: `${API_BASE_URL}${path}`, body: json };
    /**
     * The API merges top-level URL parameters with the JSON body. Keep the query
     * intact and move the projection, page and facets together when a wide
     * artwork search fills the body. The full GET URL still keys the cache.
     */
    if (path === '/artworks/search' && Buffer.byteLength(json) >= POST_BODY_LIMIT) {
      const { query, q, ...options } = body;
      const search = new URLSearchParams({ params: searchJson(options) }).toString();
      if (search.length <= MAX_GET_QUERY_BYTES) {
        post.url += `?${search}`;
        post.body = searchJson({ query, q });
      }
    }
    return this.#request(path, params, schema, ttlMs, ctx, { ...limits, post });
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
    const envelope = await this.#search(
      path,
      { ...boolQuery([], [{ terms: { id: ids } }]), limit: ids.length, fields },
      schema,
      TTL_MS.record,
      ctx,
      { maxWaitMs },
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

  /**
   * `GET <path>?ids=<csv>&fields=<fields>`, the listing-by-ids routes. The API
   * drops unknown ids and ignores request order, so `found` comes back in `ids`
   * order with the misses listed. Ids whose query fits the firewall's GET limit
   * go out as that one request; longer lists go out as consecutive chunks that
   * each fit, one after another, sharing the deadline one request gets. A failed
   * chunk fails the call. The first chunk's envelope carries the license text
   * and IIIF base, which every chunk shares.
   */
  async #getByIds(
    path: string,
    ids: readonly number[],
    fields: string,
    ctx: Context,
  ): Promise<{ envelope: IntIdListing; found: IntIdListing['data']; missing_ids: number[] }> {
    const startedAt = Date.now();
    const [first, ...rest] = idChunks(ids, fields);
    const envelope = await this.#request(
      path,
      { ids: first.join(','), fields },
      IntIdListingSchema,
      TTL_MS.record,
      ctx,
    );
    const byId = new Map(envelope.data.map((raw) => [raw.id, raw]));
    for (const chunk of rest) {
      const deadlineMs = Math.max(0, this.#retry.deadlineMs - (Date.now() - startedAt));
      const next = await this.#request(
        path,
        { ids: chunk.join(','), fields },
        IntIdListingSchema,
        TTL_MS.record,
        ctx,
        { deadlineMs },
      );
      for (const raw of next.data) byId.set(raw.id, raw);
    }
    const found: IntIdListing['data'] = [];
    const missingIds: number[] = [];
    for (const id of ids) {
      const raw = byId.get(id);
      if (raw) found.push(raw);
      else missingIds.push(id);
    }
    return { envelope, found, missing_ids: missingIds };
  }

  /**
   * `GET <path>?<params>`, cached under that URL whichever way it is sent. A
   * search passes `post`, the URL and JSON to send when the GET query
   * string would be too long; a later chunk of an ids listing passes
   * `deadlineMs`, what remains of the deadline its first chunk started; a load of
   * linked records passes `maxWaitMs`. Each attempt's body is parsed with
   * `schema`, and only a body that matches it is cached. Every URL has one
   * reader and so one schema, so a cache hit is read back without parsing again.
   *
   * Concurrent callers of one URL share one request: the first starts it under
   * its own limits, and a caller that arrives while it is in flight waits on it
   * (`#wait`) instead of sending another. A joined caller, like a cache hit,
   * reads its own copy of the body back without parsing it again.
   */
  async #request<T>(
    path: string,
    params: Record<string, string>,
    schema: z.ZodType<T>,
    ttlMs: number,
    ctx: Context,
    {
      deadlineMs = this.#retry.deadlineMs,
      maxWaitMs = deadlineMs,
      post,
    }: Partial<TimeLimits> & { post?: { url: string; body: string } } = {},
  ): Promise<T> {
    const url = new URL(`${API_BASE_URL}${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const href = url.toString();

    const cached = this.#cache.get(href);
    if (cached !== undefined) {
      // Process log, not ctx.log: the client would learn another caller made this request.
      logger.debug('Art Institute API cache hit', withExtra(ctx, { path }));
      // `schema` accepted this text before it was cached, and schemas carry no transforms.
      return JSON.parse(cached) as T;
    }

    ctx.signal.throwIfAborted();
    const inFlight = this.#inFlight.get(href);
    if (inFlight) {
      // Process log only, as for a cache hit.
      logger.debug('Art Institute API request joined', withExtra(ctx, { path }));
      const fetched = await this.#wait(inFlight, inFlight.settled, deadlineMs, ctx.signal);
      // A copy, as a cache hit is, so what one caller does to its result reaches no other.
      return JSON.parse(fetched.text) as T;
    }

    const headers = { Accept: 'application/json', 'AIC-User-Agent': this.#userAgent };
    const limits = { deadlineMs, maxWaitMs };
    const controller = new AbortController();
    // Read before the retry loop arms its clock, so it never falls after the request's real deadline.
    const deadlineAt = Date.now() + deadlineMs;
    const fetching =
      post === undefined
        ? this.#fetchResilient(href, { headers }, path, schema, limits, controller.signal, ctx)
        : this.#fetchResilient(
            post.url,
            {
              method: 'POST',
              body: post.body,
              headers: { ...headers, 'Content-Type': 'application/json' },
            },
            path,
            schema,
            limits,
            controller.signal,
            ctx,
          );
    const settled = fetching.then(
      (fetched) => {
        // One synchronous step, so a caller finds either the entry or the cached body.
        this.#release(entry);
        this.#cache.set(href, fetched.text, fetched.bytes, ttlMs);
        return fetched;
      },
      (error: unknown) => {
        // Never cached: the next caller sends the request again.
        this.#release(entry);
        throw error;
      },
    );
    const entry: InFlight = { controller, deadlineAt, href, path, settled, waiters: 0 };
    this.#inFlight.set(href, entry);
    return (await this.#wait(entry, settled, deadlineMs, ctx.signal)).body;
  }

  /**
   * One caller's wait on a shared request. It settles with the request, or ends
   * early for this caller alone: with its own `signal.reason` when cancelled, or
   * with a `Timeout` when its own deadline passes first, which only a joiner whose
   * deadline ends before the request's can meet (a later chunk of an ids listing).
   * A joiner takes no pacer slot, so a linked load's `maxWaitMs` does not bound it.
   * The last caller to leave removes the entry, then aborts the request, which
   * leaves the pacer's queue or stops its fetch.
   */
  #wait<B>(
    entry: InFlight,
    settled: Promise<B>,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<B> {
    const { promise, resolve, reject } = Promise.withResolvers<B>();
    const joinedAt = Date.now();
    const done = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      done.abort();
      clearTimeout(timer);
    };
    const leave = (reason: unknown) => {
      stop();
      reject(reason);
      entry.waiters -= 1;
      if (entry.waiters > 0) return;
      // Removed first, so no caller joins a request that is being aborted.
      this.#release(entry);
      entry.controller.abort(reason);
    };
    entry.waiters += 1;
    signal.addEventListener('abort', () => leave(signal.reason), {
      once: true,
      signal: done.signal,
    });
    if (joinedAt + deadlineMs < entry.deadlineAt) {
      timer = setTimeout(
        () =>
          leave(
            timeout(`AicService ${entry.path} exceeded its ${deadlineMs}ms retry deadline.`, {
              reason: 'retry_deadline_exceeded',
              deadlineMs,
              elapsedMs: Date.now() - joinedAt,
            }),
          ),
        deadlineMs,
      );
    }
    settled.then(
      (value) => {
        stop();
        resolve(value);
      },
      (error: unknown) => {
        stop();
        reject(error);
      },
    );
    // The first attempt can start, and the signal abort, before the listener above existed.
    if (signal.aborted) leave(signal.reason);
    return promise;
  }

  /** Forgets `entry` unless a later request for its URL has already replaced it. */
  #release(entry: InFlight): void {
    if (this.#inFlight.get(entry.href) === entry) this.#inFlight.delete(entry.href);
  }

  /**
   * Retry outside, pacer inside: every attempt is re-paced and its queue time is
   * charged to the deadline. A pacer shed (the attempt could not start within
   * `maxWaitMs` or what remains of the deadline) is not retried and leaves as
   * `rate_limited` so the calling tool's recovery applies. The loop runs on
   * `signal`, the shared request's own, so no one caller's cancellation stops it;
   * `ctx` is the starting caller's, which its retry and schema log lines name.
   */
  async #fetchResilient<T>(
    target: string,
    init: RequestInit,
    path: string,
    schema: z.ZodType<T>,
    { deadlineMs, maxWaitMs }: TimeLimits,
    signal: AbortSignal,
    ctx: Context,
  ): Promise<FetchedBody<T>> {
    try {
      return await withRetry(
        (attempt) =>
          this.#pacer.run(
            (signal) =>
              this.#attempt(target, init, { path, schema }, signal, attempt.remainingMs, ctx),
            { signal: attempt.signal, maxWaitMs: Math.min(maxWaitMs, attempt.remainingMs) },
          ),
        {
          operation: `AicService ${path}`,
          context: ctx,
          signal,
          maxRetries: this.#retry.maxRetries,
          baseDelayMs: this.#retry.baseDelayMs,
          maxDelayMs: 15_000,
          deadlineMs,
        },
      );
    } catch (error) {
      if (error instanceof McpError && error.data?.reason === 'pacer_shed') {
        const retryAfter = error.data.retryAfter;
        throw rateLimited(
          'Requests to the Art Institute API are queued behind its rate limit, and this call could not start within its time budget.',
          { reason: 'rate_limited', ...(retryAfter !== undefined ? { retryAfter } : {}) },
          { cause: error },
        );
      }
      throw error;
    }
  }

  /** One paced attempt: fetch, read the body under the byte ceiling, classify. */
  async #attempt<T>(
    target: string,
    init: RequestInit,
    expected: ExpectedBody<T>,
    signal: AbortSignal,
    remainingMs: number,
    ctx: Context,
  ): Promise<FetchedBody<T>> {
    const timeoutMs = Math.max(0, Math.min(ATTEMPT_TIMEOUT_MS, remainingMs));
    const timer = new AbortController();
    const handle = setTimeout(() => timer.abort(), timeoutMs);
    try {
      const response = await this.#fetch(target, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.any([signal, timer.signal]),
      });
      const read = await readBounded(response, MAX_BODY_BYTES);
      return classify(response, read, expected, ctx);
    } catch (error) {
      if (error instanceof McpError) throw error;
      // Caller cancellation or the retry deadline: withRetry owns that classification.
      if (signal.aborted) throw error;
      if (timer.signal.aborted) {
        throw timeout(`The Art Institute API did not respond within ${timeoutMs} ms.`, {
          timeoutMs,
        });
      }
      throw serviceUnavailable(
        `Could not reach the Art Institute API: ${error instanceof Error ? error.message : String(error)}`,
        undefined,
        { cause: error },
      );
    } finally {
      clearTimeout(handle);
    }
  }
}

// --- Request helpers -----------------------------------------------------------

/** The index stores composed text and does not compose search input. */
function searchJson(body: Record<string, unknown>): string {
  return JSON.stringify(body, (_key, value: unknown) =>
    typeof value === 'string' ? value.normalize('NFC') : value,
  );
}

/** Bytes of the GET query string `params` encode to, without the `?` (percent-encoded, so ASCII). */
function queryBytes(params: Record<string, string>): number {
  return new URLSearchParams(params).toString().length;
}

/**
 * `ids` as consecutive chunks whose `ids=<csv>&fields=<fields>` query each fits
 * the firewall's GET limit: one chunk when the whole list fits, otherwise each
 * filled as far as it fits. One id with every artwork section is about 710
 * bytes, so every chunk holds at least one.
 */
function idChunks(ids: readonly number[], fields: string): [number[], ...number[][]] {
  const fits = (chunk: readonly number[]) =>
    queryBytes({ ids: chunk.join(','), fields }) <= MAX_GET_QUERY_BYTES;
  if (fits(ids)) return [[...ids]];
  let chunk: number[] = [];
  const chunks: [number[], ...number[][]] = [chunk];
  for (const id of ids) {
    if (chunk.length > 0 && !fits([...chunk, id])) {
      chunk = [];
      chunks.push(chunk);
    }
    chunk.push(id);
  }
  return chunks;
}

/** One artwork listing plus sounds, sections, texts and alternate image widths. */
const BURST_STARTS = 5;

function buildPacer(requestsPerMinute: number): Pacer {
  const limits = [{ requests: requestsPerMinute, perMs: MINUTE_MS }];
  if (requestsPerMinute > BURST_STARTS) {
    limits.push({
      requests: BURST_STARTS,
      perMs: Math.ceil((MINUTE_MS * BURST_STARTS) / requestsPerMinute),
    });
  }
  return createPacer({
    name: 'aic',
    limits,
    cooldown: { baseMs: 10_000, maxMs: 60_000 },
  });
}

/** The body as text, or `undefined` when it passed `maxBytes` (the stream is cancelled). */
async function readBounded(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: number; text: string } | undefined> {
  if (!response.body) return { bytes: 0, text: '' };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      return;
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return { bytes, text };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return;
  }
}

/** The API's own error body: `{ status: number, error: string, detail?: string }`. */
function isApiErrorBody(body: unknown): body is { error: string; status: number } {
  return isRecord(body) && typeof body.status === 'number' && typeof body.error === 'string';
}

/** The API's error as raw text: bounded and normalized; the framework owns Markdown escaping. */
function quotedApiError(error: string): string {
  return inlineText(error.length > 100 ? `${error.slice(0, 100).toWellFormed()}…` : error);
}

function retryAfterOf(response: Response): { retryAfter?: number | string } {
  const header = response.headers.get('retry-after')?.trim();
  if (!header) return {};
  return { retryAfter: /^\d+$/.test(header) ? Number(header) : header };
}

/**
 * Classifies a response by status and body, never by `content-type` (the search
 * backend's 400 is plain text served as `application/json`). A 2xx body must
 * match the reader's schema; one that does not is unreadable, like non-JSON,
 * so the retry loop tries again and nothing is cached.
 */
function classify<T>(
  response: Response,
  read: { bytes: number; text: string } | undefined,
  { path, schema }: ExpectedBody<T>,
  ctx: Context,
): FetchedBody<T> {
  const { status } = response;
  // The API's routes never redirect, so one is not followed and not retried; Location stays off the wire.
  if (status >= 300 && status < 400) {
    throw serviceUnavailable(
      `The Art Institute API answered with a redirect (HTTP ${status}), which this server does not follow.`,
      { retryable: false, status },
    );
  }
  if (read === undefined) {
    throw serviceUnavailable(
      `The Art Institute API sent an unreadable response (HTTP ${status}, larger than ${MAX_BODY_BYTES} bytes).`,
      { status },
    );
  }
  const body = parseJson(read.text);

  if (status >= 200 && status < 300) {
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      // Which upstream fields failed is for operators: the caller's message stays fixed.
      logger.debug(
        'Art Institute API response did not match its schema',
        withExtra(ctx, {
          path,
          status,
          issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
        }),
      );
      throw serviceUnavailable(
        `The Art Institute API sent an unreadable response (HTTP ${status}, not the expected JSON envelope).`,
        { status },
      );
    }
    return { body: parsed.data, bytes: read.bytes, text: read.text };
  }

  if (status === 429) {
    throw rateLimited('The Art Institute API is rate limiting this server (HTTP 429).', {
      reason: 'rate_limited',
      status,
      ...retryAfterOf(response),
    });
  }

  if (status === 403) {
    // The edge firewall's block page, never the API: not throttling, so no retry and no cooldown.
    if (!isApiErrorBody(body)) {
      throw forbidden(
        "The Art Institute API's firewall blocked the request (HTTP 403 without the API error body).",
        { reason: 'request_blocked', retryable: false, status },
      );
    }
    if (WINDOW_ERRORS.has(body.error)) {
      throw validationError(
        `The Art Institute API refused the page ("${body.error}"): only the first 1,000 matches of a search are reachable.`,
        { reason: 'page_beyond_window', retryable: false },
      );
    }
    throw internalError(
      `The Art Institute API rejected the request this server built (HTTP 403, "${quotedApiError(body.error)}").`,
      { reason: 'upstream_rejected_query', retryable: false, status },
    );
  }

  if (status >= 500) {
    throw serviceUnavailable(`The Art Institute API returned HTTP ${status}.`, { status });
  }

  // 400 from the search backend names internal index names: process log only, since ctx.log reaches the client.
  logger.debug(
    'Art Institute API rejected a request',
    withExtra(ctx, { status, body: read.text.slice(0, 2_000) }),
  );
  throw internalError(
    `The Art Institute API rejected the request this server built (HTTP ${status}).`,
    {
      reason: 'upstream_rejected_query',
      retryable: false,
      status,
    },
  );
}

// --- Query building ------------------------------------------------------------

/** `{ q }` carrying the query's ranking text, or nothing when no ranking text remains. */
function rankingParam(query: string | undefined): { q?: string } {
  const q = query === undefined ? '' : rankingText(query);
  return q ? { q } : {};
}

/**
 * The `simple_query_string` must clause. Over every field (no `fields`) it
 * sends the query without its stop words and lone punctuation or symbol words,
 * including words beside parentheses or an AND operator (`withoutStopWords`), which the keyword
 * fields would hold as required terms no record carries; named text fields
 * drop both on their own, so a query with `fields` goes as typed.
 */
function simpleQuery(query: string, fields?: readonly string[]): Record<string, unknown> {
  return {
    simple_query_string: {
      query: fields ? query : withoutStopWords(query),
      ...(fields ? { fields } : {}),
      default_operator: 'and',
    },
  };
}

/** `{ query: { bool: { must?, filter?, must_not? } } }`, or nothing when there are no clauses. */
function boolQuery(
  must: readonly unknown[],
  filter: readonly unknown[],
  mustNot: readonly unknown[] = [],
): Record<string, unknown> {
  if (must.length === 0 && filter.length === 0 && mustNot.length === 0) return {};
  return {
    query: {
      bool: {
        ...(must.length > 0 ? { must } : {}),
        ...(filter.length > 0 ? { filter } : {}),
        ...(mustNot.length > 0 ? { must_not: mustNot } : {}),
      },
    },
  };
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

/** Required clauses only. Missing fields are handled in must_not. */
function artworkFilters(params: ArtworkSearchParams): unknown[] {
  const filter: unknown[] = [];
  if (params.artist) {
    const match = {
      match: { artist_titles: { query: artistMatchText(params.artist), operator: 'and' } },
    };
    const value = artistCreditPattern(params.artist);
    if (value) {
      const credit = { regexp: { 'artist_titles.keyword': { value, case_insensitive: true } } };
      filter.push({ bool: { should: [match, credit] } });
    } else filter.push(match);
  }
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
  if (params.provenance === 'recorded') filter.push(HAS_PROVENANCE);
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
      artist_display: nonEmpty(raw.artist_display),
      artist_id: Number.isInteger(raw.artist_id) ? (raw.artist_id as number) : undefined,
      date_display: nonEmpty(raw.date_display),
      date_start: plausibleYear(raw.date_start),
      date_end: plausibleYear(raw.date_end),
      medium: nonEmpty(raw.medium_display),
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

function toArtworkDetail(raw: RawArtwork, iiifUrl: string): ArtworkDetail {
  const summary = toArtworkSummary(raw, iiifUrl);
  const altTitles = stringList(raw.alt_titles).map((title) => htmlField(title) ?? title);
  const altImages = altImageIds(raw).map((imageId) =>
    iiifImageLinks(iiifUrl, imageId, summary.is_public_domain),
  );
  return {
    ...summary,
    ...definedOnly({
      alt_titles: altTitles.length > 0 ? altTitles : undefined,
      date_qualifier: nonEmpty(raw.date_qualifier_title),
      dimensions: nonEmpty(raw.dimensions),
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
    artist_ids: integerList(raw.artist_ids),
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
