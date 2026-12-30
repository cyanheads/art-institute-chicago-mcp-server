/**
 * @fileoverview Metadata and attribution shared by catalogue search and section reads.
 * @module mcp-server/tools/catalogue-output
 */

import { z } from '@cyanheads/mcp-ts-core';
import { inlineSafe, printableUrl, quoteBlock } from '@/services/aic/aic-text.js';
import { CATALOGUE_SOURCES } from '@/services/aic/catalogue-sections.js';
import { titleText } from './artwork-output.js';

/** A record remains readable by id and source even if the museum supplies no usable link. */
export const sectionSchema = z
  .object({
    source: z
      .enum(CATALOGUE_SOURCES)
      .describe(
        'Museum writing source; pass the same source with id to artic_read_catalogue_section.',
      ),
    id: z.number().describe('API record id; pass with source to artic_read_catalogue_section.'),
    title: z.string().describe('Record title, empty when none is listed.'),
    author: z
      .string()
      .optional()
      .describe('Author credit when recorded, as on digital publication articles.'),
    web_url: z
      .string()
      .optional()
      .describe(
        'Published page address. Original catalogue addresses may redirect to a migration notice linking republished catalogues.',
      ),
    publication_title: z
      .string()
      .optional()
      .describe(
        'Catalogue or digital publication title. Always present for catalogues (empty when unlisted); present for digital_publications when loaded; absent for articles and press_releases.',
      ),
    publication_id: z
      .number()
      .optional()
      .describe(
        'Catalogue or digital publication id for publication_id in artic_search_catalogues, when recorded.',
      ),
    artwork_id: z
      .number()
      .optional()
      .describe('Linked artwork id for artic_get_artworks, when recorded on catalogue sections.'),
    accession: z
      .string()
      .optional()
      .describe('Museum accession number, when recorded on catalogue sections.'),
  })
  .describe(
    'One museum writing record (catalogue section, digital publication article, article, or press release) and its recorded links.',
  );

/** Every response includes the museum’s terms, including a search with no results. */
export const catalogueTerms = {
  license_text: z
    .string()
    .describe('Verbatim museum license for this material. Retain all notices.'),
  source_citation: z.string().describe('Author and source credit to keep with this material.'),
};

/** Render the bibliographic fields without turning museum text into Markdown. */
export function sectionLines(section: z.infer<typeof sectionSchema>) {
  const lines = [
    `## ${titleText(section.title)} (id ${section.id})`,
    `- **Source:** ${section.source}`,
  ];
  if (section.author) lines.push(`- **Author:** ${inlineSafe(section.author)}`);
  if (section.publication_title !== undefined)
    lines.push(`- **Catalogue:** ${titleText(section.publication_title)}`);
  if (section.publication_id !== undefined)
    lines.push(`- **Publication id:** ${section.publication_id}`);
  if (section.artwork_id !== undefined) lines.push(`- **Artwork id:** ${section.artwork_id}`);
  if (section.accession) lines.push(`- **Accession:** ${inlineSafe(section.accession)}`);
  if (section.web_url) {
    const label = section.source === 'catalogues' ? 'Original address' : 'Web';
    lines.push(`- **${label}:** ${printableUrl(section.web_url)}`);
  }
  return lines;
}

/** The notice is upstream text, while the citation is authored by the server. */
export function termsLines(license: string, citation: string) {
  return ['', '## License', quoteBlock(license), '', `**Source citation:** ${citation}`];
}
