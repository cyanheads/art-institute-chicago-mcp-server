/**
 * @fileoverview Art Institute of Chicago API response schemas, raw record
 * types, and the normalized domain shapes the service returns. There is one
 * response schema per shape a reader reads, and each requires only what its
 * reader reads: record fields other than `id`, and the envelope's `info` and
 * `config`, pass through to normalizers that read them defensively. Schemas
 * carry no transforms or defaults, so a cached body read back with
 * `JSON.parse` has the shape its schema accepted. Raw record fields are
 * optional unless the API guarantees them; normalized shapes omit what the
 * upstream left empty.
 * @module services/aic/types
 */

import { z } from '@cyanheads/mcp-ts-core';

// --- Response schemas --------------------------------------------------------

const count = z.int().nonnegative();

/** Every 2xx body carries a `data` array. */
const RawEnvelopeSchema = z.looseObject({ data: z.array(z.unknown()) });
export type RawEnvelope = z.infer<typeof RawEnvelopeSchema>;

/** `ids=` listings and the `/sections` id search: rows with an integer `id`; no `pagination`. */
export const IntIdListingSchema = RawEnvelopeSchema.extend({
  data: z.array(z.looseObject({ id: z.int() })),
});
export type IntIdListing = z.infer<typeof IntIdListingSchema>;

/** The `/sounds`, `/texts`, and `/images` id searches: rows with a uuid string `id`. */
export const StringIdListingSchema = RawEnvelopeSchema.extend({
  data: z.array(z.looseObject({ id: z.string() })),
});

/** The paged searches (artworks, agents, exhibitions, mobile sounds): rows and the total paging reads. */
export const PagedSearchSchema = IntIdListingSchema.extend({
  pagination: z.looseObject({ total: count }),
});

/** A terms-aggregation bucket; `key` is a number on a numeric field such as `artist_ids`. */
const RawBucketSchema = z.looseObject({
  key: z.union([z.string(), z.number()]),
  doc_count: count,
});

function termsAggregation<Bucket extends z.ZodType>(bucket: Bucket) {
  return z.looseObject({ buckets: z.array(bucket), sum_other_doc_count: count });
}

const RawAggregationSchema = termsAggregation(RawBucketSchema);

/** A `top_hits` sub-aggregation; each hit's `_source` is read defensively. */
const RawTopHitsSchema = z.looseObject({
  hits: z.looseObject({ hits: z.array(z.looseObject({ _source: z.unknown().optional() })) }),
});

/** `aggregate()`: the vocabulary aggregation `v`. */
export const VocabularySchema = RawEnvelopeSchema.extend({
  aggregations: z.looseObject({ v: RawAggregationSchema }),
});

/** `artistWorkStats()`: one bucket per credited agent, each with its sample `works`. */
export const ArtistWorkStatsSchema = RawEnvelopeSchema.extend({
  aggregations: z.looseObject({
    by_artist: termsAggregation(RawBucketSchema.extend({ works: RawTopHitsSchema })),
  }),
});

/** Each facet's aggregation; the artist facet's buckets carry the `label` hit that names them. */
const FacetAggregationsSchema = z
  .looseObject({
    department: RawAggregationSchema,
    artwork_type: RawAggregationSchema,
    style: RawAggregationSchema,
    subject: RawAggregationSchema,
    classification: RawAggregationSchema,
    material: RawAggregationSchema,
    technique: RawAggregationSchema,
    theme: RawAggregationSchema,
    place_of_origin: RawAggregationSchema,
    gallery: RawAggregationSchema,
    artist: termsAggregation(RawBucketSchema.extend({ label: RawTopHitsSchema })),
  } satisfies Record<FacetName, z.ZodType>)
  .partial();
export type FacetAggregations = z.infer<typeof FacetAggregationsSchema>;

/** A collection search: a paged search carrying an aggregation for every facet it requests. */
export function artworkSearchSchema(facets: readonly FacetName[]) {
  return PagedSearchSchema.extend({ aggregations: FacetAggregationsSchema.optional() }).refine(
    (body) => facets.every((name) => body.aggregations?.[name] !== undefined),
    { path: ['aggregations'], message: 'Expected an aggregation for every requested facet' },
  );
}

// --- Raw upstream records ----------------------------------------------------

export interface RawThumbnail {
  alt_text?: string | null;
  height?: number | null;
  width?: number | null;
}

export interface RawArtwork {
  alt_image_ids?: string[] | null;
  alt_titles?: string[] | null;
  artist_display?: string | null;
  artist_id?: number | null;
  artist_ids?: number[] | null;
  artist_titles?: string[] | null;
  artwork_type_title?: string | null;
  catalogue_display?: string | null;
  classification_title?: string | null;
  copyright_notice?: string | null;
  credit_line?: string | null;
  date_display?: string | null;
  date_end?: number | null;
  date_qualifier_title?: string | null;
  date_start?: number | null;
  department_title?: string | null;
  description?: string | null;
  dimensions?: string | null;
  edition?: string | null;
  exhibition_history?: string | null;
  /** The fiscal year in which the museum acquired the work; absent when unrecorded. */
  fiscal_year?: number | null;
  gallery_title?: string | null;
  id: number;
  image_id?: string | null;
  inscriptions?: string | null;
  is_on_view?: boolean | null;
  is_public_domain?: boolean | null;
  main_reference_number?: string | null;
  material_titles?: string[] | null;
  medium_display?: string | null;
  on_loan_display?: string | null;
  place_of_origin?: string | null;
  provenance_text?: string | null;
  publication_history?: string | null;
  publishing_verification_level?: string | null;
  section_ids?: number[] | null;
  short_description?: string | null;
  sound_ids?: string[] | null;
  style_title?: string | null;
  style_titles?: string[] | null;
  subject_titles?: string[] | null;
  technique_titles?: string[] | null;
  text_ids?: string[] | null;
  theme_titles?: string[] | null;
  thumbnail?: RawThumbnail | null;
  title?: string | null;
}

/** A `/sounds` or `/texts` record; `content` is the asset URL. */
export interface RawMediaAsset {
  content?: string | null;
  id: string;
  title?: string | null;
  type?: string | null;
}

/** The field read from an `/images` record: the source width in px. */
export interface RawImage {
  id: string;
  width?: number | null;
}

/** The fields read from a `/sections` record. */
export interface RawSection {
  id: number;
  publication_title?: string | null;
  title?: string | null;
  web_url?: string | null;
}

export interface RawAgent {
  agent_type_title?: string | null;
  alt_titles?: string[] | null;
  birth_date?: number | null;
  death_date?: number | null;
  description?: string | null;
  id: number;
  is_artist?: boolean | null;
  sort_title?: string | null;
  title?: string | null;
  ulan_id?: number | null;
}

export interface RawExhibition {
  aic_end_at?: string | null;
  aic_start_at?: string | null;
  artist_ids?: number[] | null;
  artwork_ids?: unknown[] | null;
  artwork_titles?: unknown[] | null;
  document_ids?: string[] | null;
  gallery_title?: string | null;
  id: number;
  image_id?: string | null;
  image_url?: string | null;
  is_featured?: boolean | null;
  short_description?: string | null;
  status?: string | null;
  title?: string | null;
  web_url?: string | null;
}

export interface RawMobileSound {
  id: number;
  title?: string | null;
  transcript?: string | null;
  web_url?: string | null;
}

// --- Normalized domain shapes ------------------------------------------------

/** Reuse status of an artwork image: only public-domain images are CC0. */
export type ImageRights = 'public_domain' | 'in_copyright';

export interface ArtworkImage {
  alt_text?: string;
  height?: number;
  iiif_info_url: string;
  rights: ImageRights;
  url: string;
  url_large?: string;
  width?: number;
}

export interface AltImage {
  iiif_info_url: string;
  /** 843 px, or the source width when narrower; 843 px when the width is unknown. */
  url: string;
  /** 1686 px URL, for public-domain works unless the source is known to be narrower, as on the primary image. */
  url_large?: string;
}

/** The source width of one image, from its `/images` record. */
export interface ImageWidth {
  id: string;
  /** Pixels; always a positive integer. */
  width: number;
}

/** Compact artwork row returned by collection search. */
export interface ArtworkSummary {
  acquisition_fiscal_year?: number;
  artist_display?: string;
  artist_id?: number;
  artwork_type?: string;
  date_display?: string;
  date_end?: number;
  date_start?: number;
  department?: string;
  dimensions?: string;
  gallery?: string;
  id: number;
  image?: ArtworkImage;
  is_on_view: boolean;
  is_public_domain: boolean;
  /** Accession number; empty when the museum lists none. */
  main_reference_number: string;
  medium?: string;
  place_of_origin?: string;
  publishing_level?: string;
  title: string;
  web_url: string;
}

/** An opt-in heavy-text section of an artwork record. */
export type ArtworkSection =
  'description' | 'provenance' | 'exhibition_history' | 'publication_history' | 'catalogue';

export interface RelatedMedia {
  id: string;
  title: string;
  type?: string;
  url: string;
}

/** A link to one section of a museum publication, such as a scholarly catalogue entry. */
export interface PublicationSection {
  id: number;
  /** Empty when the museum lists none. */
  publication_title: string;
  /** Empty when the museum lists none. */
  title: string;
  web_url: string;
}

/** Full artwork record returned by the `ids=` batch route. */
export interface ArtworkDetail extends ArtworkSummary {
  alt_images?: AltImage[];
  alt_titles?: string[];
  artist_ids: number[];
  artist_names?: string[];
  catalogue?: string;
  classification?: string;
  copyright_notice?: string;
  credit_line?: string;
  date_qualifier?: string;
  description?: string;
  edition?: string;
  exhibition_history?: string;
  inscriptions?: string;
  manifest_url?: string;
  materials: string[];
  on_loan?: string;
  provenance?: string;
  publication_history?: string;
  publication_sections?: PublicationSection[];
  related_media?: RelatedMedia[];
  short_description?: string;
  style?: string;
  styles: string[];
  subjects: string[];
  techniques: string[];
  themes: string[];
}

export interface FacetValue {
  count: number;
  value: string;
}

export interface ArtistFacetValue {
  artist_id: number;
  count: number;
  name?: string;
}

/** Facet dimensions `artic_search_artworks` can count over the filtered set. */
export type FacetName =
  | 'department'
  | 'artwork_type'
  | 'style'
  | 'subject'
  | 'classification'
  | 'material'
  | 'technique'
  | 'theme'
  | 'place_of_origin'
  | 'gallery'
  | 'artist';

export interface ArtworkFacets {
  artist?: ArtistFacetValue[];
  artwork_type?: FacetValue[];
  classification?: FacetValue[];
  department?: FacetValue[];
  gallery?: FacetValue[];
  material?: FacetValue[];
  place_of_origin?: FacetValue[];
  style?: FacetValue[];
  subject?: FacetValue[];
  technique?: FacetValue[];
  theme?: FacetValue[];
}

export interface Agent {
  agent_type?: string;
  alt_names: string[];
  biography?: string;
  birth_year?: number;
  death_year?: number;
  id: number;
  is_artist: boolean;
  name: string;
  sort_name?: string;
  ulan_id?: number;
}

export interface SampleWork {
  date_display?: string;
  id: number;
  title: string;
}

export interface ArtistWorkStats {
  artwork_count: number;
  sample_works: SampleWork[];
}

/** A scanned exhibition catalogue or checklist linked from `/texts`. */
export interface ExhibitionDocument {
  id: string;
  title: string;
  url: string;
}

export interface Exhibition {
  artist_ids: number[];
  artwork_count: number;
  /** Museum order. Titles appear only when requested and paired at the original index. */
  artworks: { id: number; title?: string }[];
  /** Scanned catalogues and checklists linked from `/texts`; absent when none loaded. */
  documents?: ExhibitionDocument[];
  end?: string;
  gallery?: string;
  id: number;
  image_url?: string;
  is_featured?: boolean;
  start?: string;
  status?: string;
  summary?: string;
  title: string;
  web_url?: string;
}

export interface AudioGuideStop {
  audio_url?: string;
  id: number;
  title: string;
  transcript?: string;
}
