/**
 * @fileoverview `artic_get_artworks` — full records for up to 100 artworks by
 * id in one call: curatorial text, provenance, histories, categorization,
 * image URLs with rights status, related multimedia, and publication links.
 * @module mcp-server/tools/definitions/get-artworks.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { markdownImage } from '@cyanheads/mcp-ts-core/utils';
import {
  artworkIdItem,
  blankAsUnset,
  booleanInput,
  idListInput,
  inlineSafe,
  inlineText,
  listInput,
  printableUrl,
  quoteBlock,
} from '@/services/aic/aic-text.js';
import {
  DEFAULT_SECTIONS,
  loadArtworkRecords,
  MAX_ARTWORK_IDS,
  MAX_RELATED_MEDIA,
} from '@/services/aic/artwork-records.js';
import { artworkSummaryShape, summaryLines, titleText } from '../artwork-output.js';

const SECTIONS = [
  'description',
  'provenance',
  'exhibition_history',
  'publication_history',
  'catalogue',
] as const;

const ArtworkRecordSchema = z
  .object({
    ...artworkSummaryShape,
    alt_titles: z.array(z.string()).optional().describe('Other titles the work is known by.'),
    artist_ids: z
      .array(z.number())
      .describe('Ids of every credited artist; pass one as artist_id to artic_search_artworks.'),
    artist_names: z
      .array(z.string())
      .optional()
      .describe(
        'Credited names in artist_ids order. Omitted when names cannot be paired with every id. The display credit can use another order.',
      ),
    date_qualifier: z.string().optional().describe('What the date marks, such as Made or Printed.'),
    dimensions: z.string().optional().describe('Dimensions as catalogued.'),
    inscriptions: z
      .string()
      .optional()
      .describe('Inscriptions, signatures, and marks as catalogued.'),
    credit_line: z
      .string()
      .optional()
      .describe('Credit line naming how the museum acquired the work.'),
    copyright_notice: z.string().optional().describe('Copyright notice for the work.'),
    edition: z.string().optional().describe('Edition statement for prints and multiples.'),
    classification: z.string().optional().describe('Preferred classification.'),
    style: z.string().optional().describe('Preferred style.'),
    styles: z.array(z.string()).describe('Every style the museum assigns.'),
    subjects: z.array(z.string()).describe('Subjects the museum assigns.'),
    materials: z.array(z.string()).describe('Materials the museum records.'),
    techniques: z.array(z.string()).describe('Techniques the museum records.'),
    themes: z.array(z.string()).describe('Themes the museum assigns.'),
    on_loan: z.string().optional().describe('Loan statement when the work is on loan.'),
    manifest_url: z
      .string()
      .optional()
      .describe('IIIF Presentation manifest URL; present for public-domain works.'),
    alt_images: z
      .array(
        z
          .object({
            url: z
              .string()
              .describe(
                'IIIF image 843 px wide, or the source width when the source is narrower; present for every alternate, public domain or not.',
              ),
            url_large: z
              .string()
              .optional()
              .describe(
                'IIIF image requested 1686 px wide; present only for public-domain works whose source is at least 1686 px wide or of unknown width. The museum may redirect it to the 843 px url.',
              ),
            iiif_info_url: z.string().describe('IIIF info.json URL for the image.'),
          })
          .describe('One alternate image.'),
      )
      .optional()
      .describe(
        'Alternate images (other views, details), present whether or not the work has a primary image. Their widths load in one extra request per call, sent whether or not include_related_media is set. Reusable only when is_public_domain is true.',
      ),
    description: z
      .string()
      .optional()
      .describe(
        'Curatorial description, CC BY 4.0: credit the Art Institute of Chicago and cite web_url. Present when the description section was requested and the museum wrote one.',
      ),
    short_description: z
      .string()
      .optional()
      .describe(
        'Short curatorial description, attributed like description; returned with the description section.',
      ),
    provenance: z
      .string()
      .optional()
      .describe('Ownership history; returned with the provenance section.'),
    exhibition_history: z
      .string()
      .optional()
      .describe(
        'Exhibitions the work has appeared in; returned with the exhibition_history section.',
      ),
    publication_history: z
      .string()
      .optional()
      .describe('Publications citing the work; returned with the publication_history section.'),
    catalogue: z
      .string()
      .optional()
      .describe('Catalogue raisonne entries; returned with the catalogue section.'),
    related_media: z
      .array(
        z
          .object({
            id: z.string().describe('Multimedia asset id (uuid).'),
            title: z.string().describe('Asset title; empty when the museum lists none.'),
            url: z.string().describe('Asset URL on artic.edu.'),
            type: z.string().optional().describe('Asset type, such as sound or text.'),
          })
          .describe('One related multimedia asset.'),
      )
      .optional()
      .describe(
        'Related multimedia from the museum, sound recordings (lectures, audio stops) before text documents; present when requested and at least one linked item loaded, never an empty list.',
      ),
    publication_sections: z
      .array(
        z
          .object({
            id: z
              .number()
              .describe(
                'API section id for artic_read_catalogue_section. It can differ from the number in web_url.',
              ),
            title: z.string().describe('Section title; empty when the museum lists none.'),
            publication_title: z
              .string()
              .describe('Publication the section is part of; empty when the museum lists none.'),
            web_url: z
              .string()
              .describe(
                'Original catalogue address. During migration it can open a notice linking to republished catalogues.',
              ),
          })
          .describe('One publication section.'),
      )
      .optional()
      .describe(
        'Scholarly catalogue entries and other publication sections. Read by id during the catalogue migration. Separate terms apply in publication_license_text. Present when related media was requested and at least one linked section loaded, never an empty list.',
      ),
  })
  .describe('One full artwork record.');

type ArtworkRecord = z.infer<typeof ArtworkRecordSchema>;

/** `label: a; b; c` for a non-empty list of upstream strings, inline-safe. */
function listLine(label: string, values: readonly string[]): string[] {
  return values.length > 0 ? [`- **${label}:** ${values.map(inlineSafe).join('; ')}`] : [];
}

/** `### heading` plus the upstream text as a blockquote, when present. */
function textSection(heading: string, text: string | undefined): string[] {
  return text ? ['', `### ${heading}`, quoteBlock(text)] : [];
}

function recordLines(artwork: ArtworkRecord): string[] {
  const lines = [`## ${titleText(artwork.title)} (id ${artwork.id})`, ...summaryLines(artwork)];
  lines.push(...listLine('Alternate titles', artwork.alt_titles ?? []));
  if (artwork.artist_ids.length > 0) {
    const credits = artwork.artist_ids.map((id, index) => {
      const name = artwork.artist_names?.[index];
      // Include the closing parenthesis so a final line of digits cannot open a Markdown list.
      return name === undefined ? String(id) : inlineSafe(`${id} (${name})`);
    });
    lines.push(`- **Artist ids:** ${credits.join(', ')}`);
  }
  if (artwork.date_qualifier)
    lines.push(`- **Date qualifier:** ${inlineSafe(artwork.date_qualifier)}`);
  if (artwork.dimensions) lines.push(`- **Dimensions:** ${inlineSafe(artwork.dimensions)}`);
  if (artwork.credit_line) lines.push(`- **Credit line:** ${inlineSafe(artwork.credit_line)}`);
  if (artwork.copyright_notice) {
    lines.push(`- **Copyright notice:** ${inlineSafe(artwork.copyright_notice)}`);
  }
  if (artwork.edition) lines.push(`- **Edition:** ${inlineSafe(artwork.edition)}`);
  if (artwork.classification) {
    lines.push(`- **Classification:** ${inlineSafe(artwork.classification)}`);
  }
  if (artwork.style) lines.push(`- **Style:** ${inlineSafe(artwork.style)}`);
  lines.push(
    ...listLine('Styles', artwork.styles),
    ...listLine('Subjects', artwork.subjects),
    ...listLine('Materials', artwork.materials),
    ...listLine('Techniques', artwork.techniques),
    ...listLine('Themes', artwork.themes),
  );
  if (artwork.on_loan) lines.push(`- **On loan:** ${inlineSafe(artwork.on_loan)}`);
  if (artwork.manifest_url)
    lines.push(`- **IIIF manifest:** ${printableUrl(artwork.manifest_url)}`);
  for (const [index, image] of (artwork.alt_images ?? []).entries()) {
    const large = image.url_large
      ? ` · large ${markdownImage(image.url_large, image.url_large)}`
      : '';
    lines.push(
      `- **Alternate image ${index + 1}:** display ${markdownImage(image.url, image.url)}${large} · IIIF info ${printableUrl(image.iiif_info_url)}`,
    );
  }
  lines.push(
    ...textSection('Inscriptions', artwork.inscriptions),
    ...textSection('Short description', artwork.short_description),
    ...textSection('Description', artwork.description),
    ...textSection('Provenance', artwork.provenance),
    ...textSection('Exhibition history', artwork.exhibition_history),
    ...textSection('Publication history', artwork.publication_history),
    ...textSection('Catalogue', artwork.catalogue),
  );
  if (artwork.related_media && artwork.related_media.length > 0) {
    lines.push('', '### Related media');
    for (const media of artwork.related_media) {
      // One line: the closing parenthesis after a digits-only last line would open an ordered list.
      const kind = media.type ? ` (${inlineSafe(inlineText(media.type))})` : '';
      lines.push(
        `- ${titleText(media.title)}${kind} · ${printableUrl(media.url)} · id ${inlineSafe(media.id)}`,
      );
    }
  }
  if (artwork.publication_sections && artwork.publication_sections.length > 0) {
    lines.push('', '### Publication sections');
    for (const section of artwork.publication_sections) {
      lines.push(
        `- ${titleText(section.title)} · in ${titleText(section.publication_title)} · ${printableUrl(section.web_url)} · id ${section.id}`,
      );
    }
  }
  return lines;
}

export const getArtworks = tool('artic_get_artworks', {
  title: 'Get artworks',
  description: `Fetch full Art Institute of Chicago records for up to ${MAX_ARTWORK_IDS} artworks by id in one call, returning deferred_ids for the rest: description, provenance, exhibition and publication history, dimensions, inscriptions, credit line, categorization, gallery, image URLs with rights status, related multimedia, and scholarly catalogue references with their noncommercial terms. Original addresses can lead to a migration notice linking republished catalogues. Pass a section id to artic_read_catalogue_section for the text. The long text sections are opt-in through sections; request the sections and ids your client can take, since every section on ${MAX_ARTWORK_IDS} well-documented works comes to about 1.5 MB. Ids come from artic_search_artworks, artic_search_exhibitions, or artic_search_artists.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    ids: idListInput(z.array(z.number().int().positive()).min(1).max(1000), artworkIdItem).describe(
      `Artwork ids as an array or comma-separated string, up to 1,000 supplied entries including blanks and duplicates. Comma strings also have a 100,000-character ceiling. Artwork page URLs are read as their id; blanks and duplicates are dropped. Fetches the first ${MAX_ARTWORK_IDS}; deferred_ids names the remainder.`,
    ),
    sections: blankAsUnset(
      listInput(
        z
          .array(z.enum(SECTIONS))
          .max(5)
          .default([...DEFAULT_SECTIONS]),
        5,
      ),
    ).describe(
      'Heavy text sections to include: description (also short_description), provenance, exhibition_history, publication_history, catalogue. Defaults to description and provenance; pass an empty array for none.',
    ),
    include_related_media: booleanInput(z.boolean().default(true)).describe(
      `Load what the records link to: sound recordings (lectures, audio stops) and text documents as related_media, and publication_sections. Up to ${MAX_RELATED_MEDIA} of each kind per call, one extra request per kind linked.`,
    ),
  }),
  output: z.object({
    artworks: z
      .array(ArtworkRecordSchema)
      .describe('Records in request order; ids the museum does not have are left out.'),
    missing_ids: z
      .array(z.number())
      .describe(
        'Attempted ids with no artwork, in request order; unattempted ids are not reported as missing.',
      ),
    deferred_ids: z
      .array(z.number())
      .describe(
        `Unattempted ids beyond the first ${MAX_ARTWORK_IDS}, in request order; pass them to artic_get_artworks again.`,
      ),
    license_text: z
      .string()
      .describe(
        'License statement from the API for the artwork records, verbatim; it does not cover publication_sections.',
      ),
    description_attribution: z
      .string()
      .optional()
      .describe('Attribution owed for description text (CC BY 4.0); present when any is returned.'),
    publication_license_text: z
      .string()
      .optional()
      .describe(
        'License statement from the API for publication_sections, verbatim when supplied. Noncommercial educational and personal use requires retaining notices and citing the source. Present with publication_sections. An empty value means the terms are unknown.',
      ),
    publication_citation: z
      .string()
      .optional()
      .describe(
        'Citation to keep with any use of publication_sections; present with publication_license_text.',
      ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when ids are missing or deferred, when linked sound recordings, publication sections, or text documents were capped or could not load, or when an image width is unknown, so its url requests 843 px.',
      ),
  },
  errors: [
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The Art Institute API throttled this server and retries ran out, or the shared request queue could not start the call in time.',
      retryable: true,
      recovery:
        'Wait about a minute and retry; the Art Institute API allows about 60 requests per minute from this server, so batch ids into one artic_get_artworks call.',
      thrownBy: 'service',
    },
    {
      reason: 'request_blocked',
      code: JsonRpcErrorCode.Forbidden,
      when: "The Art Institute API's firewall blocked the request, as it does for markup or script-like text and for bursts of traffic.",
      retryable: false,
      recovery:
        'Wait about a minute, then call artic_get_artworks again with the same ids; ids carry no text the firewall could object to.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected_query',
      code: JsonRpcErrorCode.InternalError,
      when: 'The Art Institute API rejected a request this server built from valid inputs.',
      retryable: false,
      recovery:
        'Retry artic_get_artworks with fewer ids, or with sections set to an empty array; the server built a request the API rejected.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const { notices, ...records } = await loadArtworkRecords(
      {
        ids: input.ids,
        sections: input.sections,
        include_related_media: input.include_related_media,
      },
      ctx,
    );
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));
    return records;
  },

  format: (result) => {
    const lines = [`# Artworks (${result.artworks.length} records)`];
    for (const artwork of result.artworks) lines.push('', ...recordLines(artwork));
    lines.push('');
    if (result.artworks.length === 0) lines.push('No records.');
    lines.push(
      `**Missing ids:** ${result.missing_ids.length > 0 ? result.missing_ids.join(', ') : 'none'}`,
      `**Deferred ids:** ${result.deferred_ids.length > 0 ? result.deferred_ids.join(', ') : 'none'}`,
    );
    if (result.description_attribution) {
      lines.push(`**Description attribution:** ${result.description_attribution}`);
    }
    lines.push('', '## License', quoteBlock(result.license_text));
    if (result.publication_license_text !== undefined) {
      lines.push(
        '',
        '## License for publication sections',
        quoteBlock(result.publication_license_text),
      );
    }
    if (result.publication_citation) {
      lines.push('', `**Publication citation:** ${result.publication_citation}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
