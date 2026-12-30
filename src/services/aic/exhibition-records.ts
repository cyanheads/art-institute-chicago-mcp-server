/**
 * @fileoverview Attaches scanned exhibition catalogues and checklists from
 * `/texts` to `artic_search_exhibitions` rows — the secondary load, whose
 * failure degrades all-or-nothing to exhibitions without `documents` rather
 * than failing the search or returning a silently truncated list.
 * @module services/aic/exhibition-records
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { getAicService } from './aic-service.js';
import { stringList } from './aic-text.js';
import type { Exhibition, ExhibitionDocument } from './types.js';

/** `/texts/search` page maximum; 101 ids are refused with HTTP 403 Invalid limit. */
const EXHIBITION_DOCUMENT_CHUNK_SIZE = 100;

/**
 * Most unique `document_ids` resolved across one exhibition search page: four
 * concurrent 100-id chunks keep `1 primary + ≤4 secondary ≤ BURST_STARTS (5)`.
 */
const MAX_EXHIBITION_DOCUMENTS = 400;

const DOCUMENTS_DEGRADED_NOTICE =
  'The scanned exhibition catalogues could not be loaded; the exhibition records themselves are complete. Call artic_search_exhibitions again to retry.';

export interface ExhibitionDocumentsResult {
  exhibitions: Exhibition[];
  /** Agent-facing notice fragments for degradation or capping; join with a space. */
  notices: string[];
}

/**
 * Resolves `document_ids` for `exhibitions` through concurrent 100-id
 * `AicService.getTexts` chunks (capped at {@link MAX_EXHIBITION_DOCUMENTS}) and
 * attaches resolved `/texts` assets in each exhibition's deduplicated museum
 * order, omitting `documents` when none resolve. Skips `/texts/search` when no
 * exhibition carries any id. Any chunk failure degrades all-or-nothing (logged
 * at warning) with a retry notice; cancellation rethrows.
 */
export async function attachExhibitionDocuments(
  exhibitions: readonly Exhibition[],
  documentIds: ReadonlyMap<number, readonly string[]>,
  ctx: Context,
): Promise<ExhibitionDocumentsResult> {
  if (exhibitions.length === 0) return { exhibitions: [], notices: [] };

  const rows = exhibitions.map((exhibition) => ({
    exhibition,
    ids: [...new Set(stringList(documentIds.get(exhibition.id)))],
  }));
  const uniqueIds = [...new Set(rows.flatMap((row) => row.ids))];
  if (uniqueIds.length === 0) return { exhibitions: [...exhibitions], notices: [] };

  const requestedIds = uniqueIds.slice(0, MAX_EXHIBITION_DOCUMENTS);
  const chunks: string[][] = [];
  for (let start = 0; start < requestedIds.length; start += EXHIBITION_DOCUMENT_CHUNK_SIZE) {
    chunks.push(requestedIds.slice(start, start + EXHIBITION_DOCUMENT_CHUNK_SIZE));
  }

  const service = getAicService();
  let batches: Awaited<ReturnType<typeof service.getTexts>>[];
  try {
    batches = await Promise.all(chunks.map((chunk) => service.getTexts(chunk, ctx)));
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (!(error instanceof McpError) || error.code === JsonRpcErrorCode.RequestCancelled) {
      throw error;
    }
    ctx.log.warning(
      'Scanned exhibition catalogues could not be loaded; returning exhibitions without them',
      { code: error.code, error: error.message },
    );
    return { exhibitions: [...exhibitions], notices: [DOCUMENTS_DEGRADED_NOTICE] };
  }

  const byId = new Map<string, ExhibitionDocument>();
  for (const batch of batches) {
    for (const item of batch.texts) {
      byId.set(item.id, { id: item.id, title: item.title, url: item.url });
    }
  }

  const attached = rows.map(({ exhibition, ids }) => {
    const documents = ids.flatMap((id) => byId.get(id) ?? []);
    return documents.length > 0 ? { ...exhibition, documents } : exhibition;
  });

  const notices: string[] = [];
  if (uniqueIds.length > MAX_EXHIBITION_DOCUMENTS) {
    const pastCap = new Set(uniqueIds.slice(MAX_EXHIBITION_DOCUMENTS));
    const cappedIds = rows
      .filter(({ ids }) => ids.some((id) => pastCap.has(id)))
      .map(({ exhibition }) => exhibition.id);
    if (exhibitions.length === 1) {
      notices.push(
        `Scanned exhibition catalogues are capped at ${MAX_EXHIBITION_DOCUMENTS} document ids per call. Exhibition ${cappedIds[0]} alone exceeds this cap.`,
      );
    } else if (cappedIds.length === 1) {
      notices.push(
        `Scanned exhibition catalogues are capped at ${MAX_EXHIBITION_DOCUMENTS} document ids per call; exhibition ${cappedIds[0]} is missing some or all of them. Call artic_search_exhibitions with a smaller limit to load them.`,
      );
    } else {
      notices.push(
        `Scanned exhibition catalogues are capped at ${MAX_EXHIBITION_DOCUMENTS} document ids per call; exhibitions ${cappedIds.join(', ')} are missing some or all of them. Call artic_search_exhibitions with a smaller limit to load them.`,
      );
    }
  }

  return { exhibitions: attached, notices };
}
