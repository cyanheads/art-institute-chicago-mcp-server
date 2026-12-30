/**
 * @fileoverview Builds `artic_get_artworks` records: the `ids=` batch fetch
 * (primary — its failure fails the call) and the records the artworks link to:
 * `/sounds` and `/texts` media and `/sections` publication links (secondary —
 * each kind's failure degrades to records without it), and the `/images` widths
 * that size the alternate images' URLs (secondary, loaded whether or not related
 * media is requested — a failure leaves the alternates at 843 px). Shared by the
 * `artic_get_artworks` tool and the `artic://artworks/{id}` resource.
 * @module services/aic/artwork-records
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { type ArtworkBatchEntry, getAicService } from './aic-service.js';
import { iiifImageLinks, sourceWidth, UNSIZED_URL, unsizedUrlClause } from './aic-text.js';
import type { ArtworkDetail, ArtworkSection, ImageWidth } from './types.js';

/** Sections returned when the caller names none. */
export const DEFAULT_SECTIONS: readonly ArtworkSection[] = ['description', 'provenance'];

/** Most artwork ids one call attempts: the `ids=` route's maximum (101 ids are refused). */
export const MAX_ARTWORK_IDS = 100;

/** Most linked ids of one kind loaded per call, across all records: the search page maximum. */
export const MAX_RELATED_MEDIA = 100;

export const DESCRIPTION_ATTRIBUTION =
  "Description text © Art Institute of Chicago, CC BY 4.0 — cite the record's web_url.";

/** Citation the `/sections` license asks for; its envelope's `info.license_text` travels beside it. */
export const PUBLICATION_CITATION =
  'Publication sections © Art Institute of Chicago and third parties, https://www.artic.edu/terms — credit the author and the museum, and cite the section title, publication title and original web_url.';

/** Joins kind names for a notice: `a`, `a and b`, `a, b, and c`. */
const KIND_LIST = new Intl.ListFormat('en');

export interface ArtworkRecordsRequest {
  ids: readonly number[];
  include_related_media: boolean;
  sections: readonly ArtworkSection[];
}

export interface ArtworkRecordsResult {
  /** Found records, in request order. */
  artworks: ArtworkDetail[];
  /** Unattempted ids past the first 100, in request order. */
  deferred_ids: number[];
  /** Present when any returned record carries description text (CC BY 4.0). */
  description_attribution?: string;
  license_text: string;
  /** Attempted ids the API does not have, in request order. */
  missing_ids: number[];
  /** Agent-facing notice fragments, in the order they apply; join with a space. */
  notices: string[];
  /** Present, with `publication_license_text`, when any returned record carries `publication_sections`. */
  publication_citation?: string;
  /** The `/sections` license statement, verbatim. */
  publication_license_text?: string;
}

/** Fetch the first 100 of `ids` whole, size their alternate images, and attach the records they link to. */
export async function loadArtworkRecords(
  request: ArtworkRecordsRequest,
  ctx: Context,
): Promise<ArtworkRecordsResult> {
  const attemptedIds = request.ids.slice(0, MAX_ARTWORK_IDS);
  const deferredIds = request.ids.slice(MAX_ARTWORK_IDS);
  const service = getAicService();
  const batch = await service.getArtworks(attemptedIds, request.sections, ctx);
  /**
   * Every alternate's url needs its width, so the widths load whether or not related media does.
   * Queue widths last so linked records get the remaining slots first when a burst is
   * partly spent. Alternates can still use the 843 px url if the widths cannot load.
   */
  const [linked, widths] = await Promise.all([
    request.include_related_media ? attachLinkedRecords(batch.entries, ctx) : undefined,
    loadLinked(batch.entries, ctx, {
      kind: 'alternate image widths',
      idsOf: (entry) => entry.alt_image_ids,
      load: async (ids) => {
        const { images: items, license_text } = await service.getImageWidths(ids, ctx);
        return { items, license_text };
      },
    }),
  ]);
  const artworks = batch.entries.map((entry, index) =>
    withAlternateWidths(linked?.artworks[index] ?? entry.detail, entry, batch.iiif_url, widths),
  );

  const notices: string[] = [];
  if (batch.entries.length === 0) {
    notices.push('None of the attempted ids exist. Find ids with artic_search_artworks.');
  } else if (batch.missing_ids.length > 0) {
    notices.push(
      `No artwork exists for id ${batch.missing_ids.join(', ')}; find ids with artic_search_artworks.`,
    );
  }
  if (deferredIds.length > 0) {
    notices.push(
      `The first ${MAX_ARTWORK_IDS} ids were attempted; call artic_get_artworks again with deferred_ids for the rest.`,
    );
  }
  if (linked) notices.push(...linked.notices);
  notices.push(...unsizedImageNotices(batch.entries, widths));

  const hasDescription = artworks.some(
    (artwork) => artwork.description !== undefined || artwork.short_description !== undefined,
  );
  return {
    artworks,
    deferred_ids: deferredIds,
    ...(hasDescription ? { description_attribution: DESCRIPTION_ATTRIBUTION } : {}),
    license_text: batch.license_text,
    missing_ids: batch.missing_ids,
    notices,
    ...(linked?.publication_license_text !== undefined
      ? {
          publication_license_text: linked.publication_license_text,
          publication_citation: PUBLICATION_CITATION,
        }
      : {}),
  };
}

/**
 * The record with its alternates rebuilt at their loaded widths, in `alt_image_ids` order. An
 * alternate whose width did not load keeps what the batch built: the 843 px url, and url_large on
 * a public-domain work.
 */
function withAlternateWidths(
  artwork: ArtworkDetail,
  entry: ArtworkBatchEntry,
  iiifUrl: string,
  widths: LinkedItems<ImageWidth>,
): ArtworkDetail {
  if (entry.alt_image_ids.length === 0) return artwork;
  const widthOf = new Map(widths.itemsOf(entry).map((image) => [image.id, image.width]));
  return {
    ...artwork,
    alt_images: entry.alt_image_ids.map((id) =>
      iiifImageLinks(iiifUrl, id, artwork.is_public_domain, widthOf.get(id)),
    ),
  };
}

/** `alternate image 2` or `alternate images 2 and 3`, numbered by position in `alt_images`. */
function alternatesAt(positions: readonly number[]): string {
  const noun = positions.length === 1 ? 'alternate image' : 'alternate images';
  return `${noun} ${KIND_LIST.format(positions.map(String))}`;
}

/**
 * Notices naming the images whose url stayed at 843 px because their width is unknown: every
 * alternate when the widths could not load, then the alternates past the cap, then the images the
 * museum records no width for (an alternate `/images` did not return with one, or a primary
 * image whose thumbnail carries none).
 */
function unsizedImageNotices(
  entries: readonly ArtworkBatchEntry[],
  widths: LinkedItems<ImageWidth>,
): string[] {
  const failed: number[] = [];
  const capped: string[] = [];
  const unrecorded: string[] = [];
  let cappedImages = 0;
  let unrecordedImages = 0;
  for (const entry of entries) {
    const { id, image } = entry.detail;
    const pastCap: number[] = [];
    const missing: number[] = [];
    if (widths.failed && entry.alt_image_ids.length > 0) {
      failed.push(id);
    } else {
      const sized = new Set(widths.itemsOf(entry).map((item) => item.id));
      for (const [index, imageId] of entry.alt_image_ids.entries()) {
        if (!sized.has(imageId)) (widths.pastCap.has(imageId) ? pastCap : missing).push(index + 1);
      }
    }
    if (pastCap.length > 0) capped.push(`${alternatesAt(pastCap)} of artwork ${id}`);
    cappedImages += pastCap.length;
    const primaryUnsized = image !== undefined && sourceWidth(image.width) === undefined;
    const parts = [
      ...(primaryUnsized ? ['the primary image'] : []),
      ...(missing.length > 0 ? [alternatesAt(missing)] : []),
    ];
    if (parts.length > 0) unrecorded.push(`${KIND_LIST.format(parts)} of artwork ${id}`);
    unrecordedImages += (primaryUnsized ? 1 : 0) + missing.length;
  }

  const notices: string[] = [];
  if (failed.length > 0) {
    const single = failed.length === 1;
    notices.push(
      `The alternate image widths could not be loaded for ${single ? 'artwork' : 'artworks'} ${failed.join(', ')}; the url of each of ${single ? 'its' : 'their'} alternate images ${UNSIZED_URL}. Call artic_get_artworks again to retry.`,
    );
  }
  if (capped.length > 0) {
    notices.push(
      `Alternate image widths load for ${MAX_RELATED_MEDIA} images per call, which leaves ${KIND_LIST.format(capped)} unsized; ${unsizedUrlClause(cappedImages)}. Call artic_get_artworks with fewer ids to size them.`,
    );
  }
  if (unrecorded.length > 0) {
    notices.push(
      `No width is recorded for ${KIND_LIST.format(unrecorded)}; ${unsizedUrlClause(unrecordedImages)}.`,
    );
  }
  return notices;
}

interface LinkedRecordsResult {
  artworks: ArtworkDetail[];
  /** Which kinds could not load, then which were capped and for which records. */
  notices: string[];
  /** Present when any record carries `publication_sections`. */
  publication_license_text?: string;
}

/**
 * Loads the records the artworks link to, one search per kind that has ids, and
 * attaches each artwork its own: sounds then texts as `related_media`, sections
 * as `publication_sections`. Each is attached only when at least one item
 * loaded, never as an empty list: an artwork whose ids all fell past the cap or
 * came back without a usable URL carries none. The kinds load concurrently, so
 * together they take no longer than one request's deadline; a failed kind
 * degrades alone, and a cancellation rethrows from whichever load meets it first.
 */
async function attachLinkedRecords(
  entries: readonly ArtworkBatchEntry[],
  ctx: Context,
): Promise<LinkedRecordsResult> {
  const service = getAicService();
  const [sounds, sections, texts] = await Promise.all([
    loadLinked(entries, ctx, {
      kind: 'sound recordings',
      idsOf: (entry) => entry.sound_ids,
      load: async (ids) => {
        const { license_text, sounds: items } = await service.getSounds(ids, ctx);
        return { items, license_text };
      },
    }),
    loadLinked(entries, ctx, {
      kind: 'publication sections',
      idsOf: (entry) => entry.section_ids,
      load: async (ids) => {
        const { license_text, sections: items } = await service.getSections(ids, ctx);
        return { items, license_text };
      },
    }),
    loadLinked(entries, ctx, {
      kind: 'text documents',
      idsOf: (entry) => entry.text_ids,
      load: async (ids) => {
        const { license_text, texts: items } = await service.getTexts(ids, ctx);
        return { items, license_text };
      },
    }),
  ]);

  const artworks = entries.map((entry) => {
    const media = [...sounds.itemsOf(entry), ...texts.itemsOf(entry)];
    const publicationSections = sections.itemsOf(entry);
    return {
      ...entry.detail,
      ...(media.length > 0 ? { related_media: media } : {}),
      ...(publicationSections.length > 0 ? { publication_sections: publicationSections } : {}),
    };
  });

  const kinds = [sounds, sections, texts];
  const failed = kinds.filter((kind) => kind.failed).map((kind) => kind.kind);
  const notices: string[] = [];
  if (failed.length > 0) {
    notices.push(
      `The linked ${KIND_LIST.format(failed)} could not be loaded; the artwork records themselves are complete. Call artic_get_artworks again to retry.`,
    );
  }
  for (const { kind, capped } of kinds) {
    if (capped.length === 0) continue;
    notices.push(
      entries.length === 1
        ? `Linked ${kind} are capped at ${MAX_RELATED_MEDIA} per call. Artwork ${capped[0]} alone exceeds this cap.`
        : `Linked ${kind} are capped at ${MAX_RELATED_MEDIA} per call; artwork ${capped.join(', ')} is missing some or all of them. Call artic_get_artworks with fewer ids to load them.`,
    );
  }
  const hasSections = artworks.some((artwork) => artwork.publication_sections !== undefined);
  if (hasSections && !sections.license_text) {
    notices.push(
      'Publication terms are unknown because the museum supplied no license text for the linked sections. Check the original catalogue before reuse.',
    );
  }
  return {
    artworks,
    notices,
    ...(hasSections ? { publication_license_text: sections.license_text } : {}),
  };
}

/** One kind of record the artworks link to by id. */
interface LinkedKind<Id, Item> {
  idsOf: (entry: ArtworkBatchEntry) => readonly Id[];
  /** The kind as notices name it: a plural noun. */
  kind: string;
  load: (ids: readonly Id[]) => Promise<{ items: readonly Item[]; license_text: string }>;
}

interface LinkedItems<Item extends { id: unknown }> {
  /** Ids of records missing some or all of their items past the cap, in request order. */
  capped: number[];
  /** The load failed, so no record has items of this kind. */
  failed: boolean;
  /** An entry's loaded items, in the order its ids list them. */
  itemsOf: (entry: ArtworkBatchEntry) => Item[];
  kind: string;
  /** The kind's license statement; empty when nothing was loaded. */
  license_text: string;
  /** Linked ids past the cap, never requested. */
  pastCap: ReadonlySet<Item['id']>;
}

/**
 * Loads the union of the entries' ids of one kind (record order, capped at 100)
 * in one search, or sends nothing when there are none. A failed load is logged
 * and reported as `failed`; cancellation rethrows.
 */
async function loadLinked<Id extends number | string, Item extends { id: Id }>(
  entries: readonly ArtworkBatchEntry[],
  ctx: Context,
  { kind, idsOf, load }: LinkedKind<Id, Item>,
): Promise<LinkedItems<Item>> {
  const union = [...new Set(entries.flatMap(idsOf))];
  const none: LinkedItems<Item> = {
    capped: [],
    failed: false,
    itemsOf: () => [],
    kind,
    license_text: '',
    pastCap: new Set(),
  };
  if (union.length === 0) return none;

  let batch: Awaited<ReturnType<typeof load>>;
  try {
    batch = await load(union.slice(0, MAX_RELATED_MEDIA));
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (!(error instanceof McpError) || error.code === JsonRpcErrorCode.RequestCancelled) {
      throw error;
    }
    ctx.log.warning(`Linked ${kind} could not be loaded; returning records without them`, {
      code: error.code,
      error: error.message,
    });
    return { ...none, failed: true };
  }

  const pastCap = new Set(union.slice(MAX_RELATED_MEDIA));
  const byId = new Map(batch.items.map((item) => [item.id, item]));
  return {
    ...none,
    capped: entries
      .filter((entry) => idsOf(entry).some((id) => pastCap.has(id)))
      .map((entry) => entry.detail.id),
    itemsOf: (entry) => idsOf(entry).flatMap((id) => byId.get(id) ?? []),
    license_text: batch.license_text,
    pastCap,
  };
}
