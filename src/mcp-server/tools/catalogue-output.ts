/**
 * @fileoverview Metadata and attribution shared by catalogue search and section reads.
 * @module mcp-server/tools/catalogue-output
 */

import { z } from '@cyanheads/mcp-ts-core';
import { inlineSafe, printableUrl, quoteBlock } from '@/services/aic/aic-text.js';
import { titleText } from './artwork-output.js';

/** A section remains readable by id even if the museum supplies no usable link. */
export const sectionSchema = z
  .object({
    id: z.number().describe('API section id for artic_read_catalogue_section.'),
    title: z.string().describe('Section title, empty when none is listed.'),
    web_url: z
      .string()
      .optional()
      .describe(
        'Original catalogue address. It may redirect to a migration notice linking republished catalogues.',
      ),
    publication_title: z.string().describe('Catalogue title, empty when none is listed.'),
    publication_id: z
      .number()
      .optional()
      .describe('Catalogue id for publication_id in artic_search_catalogues.'),
    artwork_id: z
      .number()
      .optional()
      .describe('Linked artwork id for artic_get_artworks, when recorded.'),
    accession: z.string().optional().describe('Museum accession number, when recorded.'),
  })
  .describe('A scholarly catalogue section and its recorded links.');

/** Every response includes the museum’s terms, including a search with no results. */
export const catalogueTerms = {
  license_text: z
    .string()
    .describe('Verbatim museum license for catalogue material. Retain all notices.'),
  source_citation: z
    .string()
    .describe('Author and source credit to keep with the catalogue material.'),
};

/** Render the bibliographic fields without turning museum text into Markdown. */
export function sectionLines(section: z.infer<typeof sectionSchema>) {
  const lines = [
    `## ${titleText(section.title)} (id ${section.id})`,
    `- **Catalogue:** ${titleText(section.publication_title)}`,
  ];
  if (section.publication_id !== undefined)
    lines.push(`- **Publication id:** ${section.publication_id}`);
  if (section.artwork_id !== undefined) lines.push(`- **Artwork id:** ${section.artwork_id}`);
  if (section.accession) lines.push(`- **Accession:** ${inlineSafe(section.accession)}`);
  if (section.web_url) lines.push(`- **Original address:** ${printableUrl(section.web_url)}`);
  return lines;
}

/** The notice is upstream text, while the citation is authored by the server. */
export function termsLines(license: string, citation: string) {
  return ['', '## License', quoteBlock(license), '', `**Source citation:** ${citation}`];
}
