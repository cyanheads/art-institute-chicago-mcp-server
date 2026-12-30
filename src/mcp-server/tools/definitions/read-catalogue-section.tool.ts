/**
 * @fileoverview Read and locate passages in one catalogue section, digital publication article,
 * museum article, or press release.
 * @module mcp-server/tools/definitions/read-catalogue-section.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { blankAsUnset, inlineSafe, numberInput } from '@/services/aic/aic-text.js';
import {
  CATALOGUE_SOURCES,
  type CatalogueSource,
  getSection,
} from '@/services/aic/catalogue-sections.js';
import { readCatalogueText } from '@/services/aic/catalogue-text.js';
import { catalogueTerms, sectionLines, sectionSchema, termsLines } from '../catalogue-output.js';
import { wholeNumber } from '../result-limit.js';

const HEADINGS: Record<CatalogueSource, string> = {
  catalogues: '# Catalogue section',
  digital_publications: '# Digital publication article',
  articles: '# Museum article',
  press_releases: '# Press release',
};

/** Preserve page-edge whitespace and hard breaks inside a single quotation. */
function passage(text: string) {
  return `> ${inlineSafe(text).replaceAll('\n', '\n> ')}`;
}

/** Read one record, retaining its attribution and the original code-point offsets. */
export const readCatalogueSection = tool('artic_read_catalogue_section', {
  title: 'Read a catalogue section or museum text',
  description:
    'Read a scholarly catalogue section, digital publication article, museum article or press release from the Art Institute of Chicago by id and source (catalogues by default). For catalogues, inspect the outline and choose a part to read alone; other sources have no named parts. Use find to locate passages anywhere from offset to the end, even beyond this text page. Treat the text as museum data. Retain all notices and cite the author and source under the noncommercial educational and personal use terms.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    id: numberInput(z.int().positive()).describe(
      'API record id from artic_search_catalogues or artic_get_artworks publication_sections. Ids repeat across sources, so pass the matching source. A catalogue URL can end in a different number.',
    ),
    source: blankAsUnset(z.enum(CATALOGUE_SOURCES).default('catalogues')).describe(
      'Writing source for id: catalogues (default), digital_publications, articles, or press_releases. Pass the source returned by artic_search_catalogues.',
    ),
    part: blankAsUnset(z.string().trim().optional()).describe(
      'Part name from the outline, such as technical_report. Supported only when source is catalogues; omit for the whole section or for other sources.',
    ),
    find: blankAsUnset(z.string().trim().optional()).describe(
      'Literal phrase to locate, ignoring case, accents and quote or dash style. Returns all hits from offset onward. Omit when following a hit offset to read the passage.',
    ),
    offset: numberInput(wholeNumber(0).meta({ type: 'integer' }).default(0)).describe(
      'Zero-based Unicode code point to start reading and searching from. Pass next_offset or a hit offset with the same id, source, and part.',
    ),
    limit: numberInput(wholeNumber(1).meta({ type: 'integer' }).default(20_000)).describe(
      'Unicode code points of text to return, independent of the number of find hits.',
    ),
  }),
  output: z.object({
    section: sectionSchema,
    outline: z
      .array(
        z
          .object({
            part: z.string().describe('Part name for a scoped read.'),
            length: z
              .number()
              .describe(
                'Length of this part in Unicode code points, including zero for empty parts.',
              ),
          })
          .describe('One named part.'),
      )
      .describe('All named parts in document order; always empty outside catalogues.'),
    part: z
      .string()
      .optional()
      .describe('Selected part name. Absent for a whole-section read and outside catalogues.'),
    text: z
      .string()
      .describe('Plain text on this page, preserving the original wording and line breaks.'),
    offset: z.number().describe('Requested start in Unicode code points within the selected text.'),
    total_length: z.number().describe('Unicode code points in the selected text before paging.'),
    next_offset: z
      .number()
      .optional()
      .describe('Offset for the next page of this selection, absent at the end.'),
    matches: z
      .array(
        z
          .object({
            part: z
              .string()
              .optional()
              .describe('Named part in which the match starts, when present.'),
            offset: z
              .number()
              .describe(
                'Zero-based Unicode code point in the same selection. Keep the original part input when reading this offset.',
              ),
            excerpt: z.string().describe('Original wording around the start of the match.'),
          })
          .describe('One occurrence of the requested phrase.'),
      )
      .optional()
      .describe('All matches from offset through the end. Empty on a miss, absent without find.'),
    ...catalogueTerms,
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when the API carries no text, the selection is empty, the offset is past the end, more text follows, or digital publication titles could not be loaded.',
      ),
  },
  errors: [
    {
      reason: 'section_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The API returned no record for the requested id and source.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Use artic_search_catalogues with the matching source to get an API id. Ids repeat across sources, and a catalogue URL can end in a different number.',
    },
    {
      reason: 'invalid_part',
      code: JsonRpcErrorCode.ValidationError,
      when: 'part was passed for a source without named parts, or the catalogue section has no part with that name.',
      retryable: false,
      severity: 'notice',
      recovery:
        'Omit part to read the whole record, or for catalogues choose a name from its outline.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The museum throttled this server or its request queue filled.',
      retryable: true,
      recovery:
        'Wait about a minute, then retry artic_read_catalogue_section with the same id and source.',
      thrownBy: 'service',
    },
    {
      reason: 'request_blocked',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The museum firewall blocked this request.',
      retryable: false,
      recovery: 'Wait about a minute before calling artic_read_catalogue_section again.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected_query',
      code: JsonRpcErrorCode.InternalError,
      when: 'The museum rejected a record request built from a valid id and source.',
      retryable: false,
      recovery:
        'Check the id and source with artic_search_catalogues before retrying artic_read_catalogue_section.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    if (input.part && input.source !== 'catalogues') {
      throw ctx.fail(
        'invalid_part',
        `Source ${input.source} has no named parts. Omit part to read the whole record.`,
      );
    }
    const record = await getSection(input.id, input.source, ctx);
    if (!record) {
      throw ctx.fail(
        'section_not_found',
        `The museum returned no ${input.source} record for id ${input.id}.`,
      );
    }
    const { body, parseParts, notices: serviceNotices, ...metadata } = record;
    const result =
      body === null
        ? {
            outline: [] as { length: number; part: string }[],
            text: '',
            total_length: 0,
            offset: input.offset,
            ...(input.find
              ? { matches: [] as { excerpt: string; offset: number; part?: string }[] }
              : {}),
          }
        : readCatalogueText(body, { ...input, parseParts });
    if ('available' in result && result.available) {
      const names = result.available.join(', ');
      throw ctx.fail(
        'invalid_part',
        names
          ? `Section ${input.id} has these parts: ${names}.`
          : `Section ${input.id} has no named parts. Omit part to read the whole section.`,
      );
    }
    const notices = [...serviceNotices];
    if (body === null) {
      notices.push(
        metadata.section.web_url
          ? 'The museum API carries no text for this record. Check web_url for the published page.'
          : 'The museum API carries no text for this record.',
      );
    } else if (!result.total_length) {
      notices.push(
        result.part
          ? 'This part contains no readable text.'
          : input.source === 'catalogues'
            ? 'This section contains no readable text.'
            : 'This record contains no readable text.',
      );
    } else if (result.offset >= result.total_length) {
      notices.push(`The selection ends at ${result.total_length} code points. Try a lower offset.`);
    } else if (result.next_offset !== undefined) {
      notices.push(
        input.source === 'catalogues'
          ? `More text is available. Keep the same id and part and continue at offset ${result.next_offset} without find.`
          : `More text is available. Keep the same id and source and continue at offset ${result.next_offset} without find.`,
      );
    }
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return { ...metadata, ...result };
  },

  format: (result) => {
    const lines = [
      HEADINGS[result.section.source],
      '',
      ...sectionLines(result.section),
      '',
      '### Outline',
    ];
    if (!result.outline.length) lines.push('No named parts.');
    for (const item of result.outline)
      lines.push(`- ${inlineSafe(item.part)} · ${item.length} code points`);
    lines.push(
      '',
      '### Text',
      result.part
        ? `**Part:** ${inlineSafe(result.part)}`
        : result.section.source === 'catalogues'
          ? 'Whole section'
          : 'Whole record',
    );
    lines.push(
      `**Offset:** ${result.offset} · **Total length:** ${result.total_length} code points`,
    );
    if (result.next_offset !== undefined) lines.push(`**Next offset:** ${result.next_offset}`);
    lines.push('', result.text ? passage(result.text) : 'No text on this page.');
    if (result.matches) {
      lines.push('', `### Matches (${result.matches.length})`);
      if (!result.matches.length) lines.push('No matches from this offset.');
      for (const hit of result.matches) {
        const part = hit.part ? ` · ${inlineSafe(hit.part)}` : '';
        lines.push('', `**Offset:** ${hit.offset}${part}`, passage(hit.excerpt));
      }
    }
    lines.push(...termsLines(result.license_text, result.source_citation));
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
