---
name: art-institute-chicago-guide
description: Use the artic_* tools for Art Institute of Chicago research and visit planning. Follow artist credits, filter by size, trace provenance and exhibitions, read catalogues and museum writing, match audio stops to works, count large results, filter events and hours, and check reuse terms.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.8"
---

## Scope

Use this keyless API for the Art Institute of Chicago’s collection, credits, exhibitions, audio guide, scholarly catalogues, digital publications, museum articles, press releases, events and opening hours. For a comparison with another museum, join on names, titles and dates. Very few artist records carry a Getty `ulan_id`. Image URLs are built from records and can stop working when the museum replaces an image. Searches reach the first 1,000 matches.

## Identifiers

| Identifier | Comes from | Goes to |
|:--|:--|:--|
| Artwork id (integer) | artic_search_artworks rows, exhibition `artworks[]`, artist `sample_works`; write a page link as `https://www.artic.edu/artworks/<id>`: artic_get_artworks also reads http, no `www.`, a trailing slug, a query or fragment, and any case | artic_get_artworks; artic_search_exhibitions and artic_search_catalogues (`source: "catalogues"` only) take a numeric `artwork_id` |
| Agent id (integer: person, culture, or organization) | artic_search_artists; an artwork's `artist_id` / `artist_ids`; artist facet rows | artic_search_artworks `artist_id`; artic_search_exhibitions `artist_id`; artic_search_artists `ids` |
| Catalogue or writing record id + `source` | `publication_sections[].id` (`source: "catalogues"`) or artic_search_catalogues `sections[].id` and `sections[].source` | artic_read_catalogue_section `id` with the same `source` (`catalogues`, `digital_publications`, `articles`, or `press_releases`). Ids repeat across sources, and a catalogue `web_url` can end in a different number |
| Publication id | artic_search_catalogues or reader `publication_id` (`catalogues` or `digital_publications`) | artic_search_catalogues `publication_id` with the matching `source` for other records in the volume |
| Exhibition id, audio-guide stop id, related-media or exhibition `documents` uuid, event and occurrence ids | Their own results | No tool takes these. Use the returned links where available |
| `ulan_id` | artist records, rarely | Getty ULAN outside this server, never a museum id |

## Gates

**Works by someone: filter by `artist_id`, not `query`.** Query text also matches descriptions and provenance, so a name as query returns every work that mentions the artist. `monet` as query matches about three times as many works as Monet's own `artist_id`. Resolve the name with artic_search_artists, then filter artic_search_artworks by the id.

**Cultures are agents.** Ancient and unattributed works credit a culture as their artist: "Moche" is an agent with type Culture. Resolve it with artic_search_artists and filter by `artist_id`. That is more complete than `place_of_origin`, and more precise than query text, which also returns works that only mention the culture.

**`place_of_origin` is not hierarchical.** Values mix countries, regions, and cities. Most Moche works are tagged `peruvian north coast`, not `peru`. Seurat's *La Grande Jatte* is `france` and Caillebotte's *Paris Street; Rainy Day* is `paris`. A country value excludes its own cities and regions. Facet `place_of_origin` over your set first to see which values to include.

**Use the museum’s vocabulary.** Whole values ignore case, straight versus curly apostrophes, common dash variants and repeated spaces. Accents still matter except in `place_of_origin`. For example, style `chimu` misses `chimú`. Try artic_lookup_vocabulary with accent-insensitive `contains` and copy the returned label. Some labels end midword at 40 characters, such as `gelatin silver (developing-out-paper) pr`.

**A work's exhibition history is in its record, not in the exhibition links.** The `artwork_id` and `artist_id` filters on artic_search_exhibitions see only shows whose record lists artworks, which is a small share. For *La Grande Jatte*, `artwork_id` returns nothing, yet its `exhibition_history` section lists shows from 1886 on. The museum's own 2004 Seurat exhibition exists in the exhibition records but lists no artworks. To answer "where has this work been shown", request the `exhibition_history` section from artic_get_artworks. To get a show's dates, gallery, web page, and linked scanned catalogues or checklists (`documents`, often titled with file names), search artic_search_exhibitions by query text. If you need a checklist of the works the show lists, set `include_artwork_titles: true` on that search. Pass `artworks[].id` to artic_get_artworks for full records or missing titles.

**Check the publishing level before interpreting gaps.** `Web Basic` records lack provenance, exhibition history, publication history and inscriptions. To review fuller records without provenance text, combine `publishing_level: ["Web Cataloged", "Web Everything"]` with `provenance: "unrecorded"`. This excludes unknown levels too. Describe missing text as a gap in the published record. Ownership may be documented elsewhere.

**Exhibition `status` does not mean current.** Shows that closed years ago can still read `Confirmed`. Use `when` (current, upcoming, past) or the date range instead. An exhibition row with no `end` has no recorded closing date, which is not the same as still open. `when` and the date filters read `status` only for those rows: one marked `Closed` counts as past (a window reads it as running on its opening date alone), and any other runs on from its opening. A row with no `start` is never current or upcoming, and a row with no dates at all matches no window, so a date search is not proof a show did not happen.

**Stop words and phrase quotes.** Artist search ignores common English stop words. With `artists_only: false`, `Palanquinos the` finds *Master of Palanquinos*. Artwork, exhibition, audio, and event searches drop standalone words such as `the`, `of` and `a`, and punctuation standing alone such as `&`, when other terms remain. `The+Old+Guitarist` and `The Old Guitarist` both require `Old` and `Guitarist` and `Currier & Ives` searches `Currier Ives`. Words inside a quoted phrase stay, and balanced curly double quotes (`“…”`, `„…“`, `„…”`) and guillemets (`«…»`) work as straight phrase quotes across search tools. A word touching a parenthesis counts as its own word, and the parentheses stay: `(Jean Patchett), New York` searches `(Jean Patchett)New York`. A query needs a word or number: punctuation alone is refused, and `*` alone matches everything, so use it to list by the other filters.

**Firm and partner names.** Keep the conjunction in `Pond and Pond` to distinguish the firm from Clayton Pond. `Adler and Sullivan` finds the longer credit `Adler & Sullivan, Architects`. A pair may have separate credits. Try `Ray Eames` alone and check `artist_names` beside `artist_ids` on the full record. When names are missing, resolve the ids with artic_search_artists. The order of `artist_display` can differ.

**Acquisition years are fiscal years, and many works have none.** `acquisition_fiscal_year` is the fiscal year the museum acquired the work. The year that starts `main_reference_number` cannot establish it (accession 1985.1103 carries fiscal year 2006), and it is absent when unrecorded. `acquired_from` and `acquired_to` never match a work without one, so a count under them is a floor, not the full set; the response notice says so. `sort: acquired_desc` lists recent acquisitions first and `acquired_asc` oldest first, both with unrecorded works last.

**`has_image` includes works with only alternate views.** A search row carries `image` for a primary image alone, and a notice names the returned rows without one. Read their `alt_images` from artic_get_artworks.

**Date sorts keep undated works.** `date_asc` and `date_desc` order by start year with works that have none last, and leave out only records with a placeholder start year. Year filters, unlike sorts, never match a work with no start year.

**Size filters use whole centimetres rounded down.** `height_from`/`height_to` and `width_from`/`width_to` take positive integers (≥ 1 cm; 20.3 cm is indexed as 20), count diameter when height or width is absent, and exclude works without structured dimensions (the notice says so). A work can hold several measurements (unframed, framed, sheet) and matches when any one fits, so height and width can come from different measurements; check `dimensions` on the returned search row.

## Licensing by output

| What you pass on | Duty |
|:--|:--|
| Titles, dates, credits, facets, exhibition records | CC0, nothing owed |
| `description` or `short_description` text | Credit the Art Institute of Chicago with the record's `web_url` (the response carries `description_attribution`) |
| An image, primary or in `alt_images` | Reusable only when `image.rights` is `public_domain` (for an alternate, when the work's `is_public_domain` is true); only those records carry `url_large` (1686px, on the primary image and each alternate whose source is at least that wide or of unknown width; the museum may redirect it to the 843px `url`) and `manifest_url`. The 843px `url` (the source width when narrower) on an `in_copyright` work is for viewing, so don't offer it for download, print, or reuse |
| `related_media` and exhibition `documents` titles and links (sound recordings, text documents, scanned catalogues) | CC0, nothing owed. That covers the record, not the file at `url`: linked texts and scanned catalogues can carry third-party rights beyond CC0, so check the file before reusing it |
| Catalogues, digital publications, museum articles and press releases | Retain `publication_license_text` and `publication_citation` from artwork records, or `license_text` and `source_citation` from the catalogue tools (each `source` carries its own citation). Cite the author, museum, title, publication title and original address where available. Follow the noncommercial educational and personal use terms |
| Events and hours | Keep `license_text` and `source_citation` with the schedule and observe the noncommercial use terms |
| An audio-guide transcript or MP3 | Noncommercial educational or personal use only. Keep the response's `license_text` and `source_citation` with it |

## Workflows

**Counts and breakdowns.** An artwork search with `limit` 0 and facets returns exact totals, even far past 1,000, with no rows. Each facet lists its top 15 values, and `facets` takes all eleven names in one call: department, artwork_type, style, subject, classification, material, technique, theme, place_of_origin, gallery, and artist. Department, artwork type, and place of origin hold at most one value per work, so their counts never overlap; they add up to the total only when the facet lists every value (it shows the top 15) and every work carries one. Style, subject, classification, material, technique, theme, and artist hold several values per work, so their counts overlap. In the Moche set, `ceramics`, `earthenware`, and `art of the americas` each cover nearly every work, so don't sum them or read them as shares. Gallery holds at most one value, but only works on view carry one, so its counts cover on-view works alone. To ask which galleries hold a set, filter `on_view_only` and facet `gallery`. To count a value that is not among the top 15, list candidates with artic_lookup_vocabulary, whose counts span the whole collection (or public-domain works only), then run one `limit` 0 search per value with your other filters.

**Listing more than 1,000 artworks.** Paging stops at match 1,000, and a page holds up to 100 rows (the default is 10, so set `limit`; artic_get_artworks and artist `ids` also take 100 ids per call, with `deferred_ids` for the rest). Any positive page size up to 100 can reach match 1,000: one that doesn't divide 1,000 ends on a shorter page, and the notice says so. Keep the same `limit` when following `next_page`. Split the set with filters until each slice holds under 1,000, and check each slice's total with `limit` 0 before listing it. Year windows, department, artwork type, or one facet value per slice all work. Year filters match by overlap: a work dated 1400–1599 falls into every window inside that span. Adjacent year slices therefore repeat broadly dated works, so dedupe by id and read `date_display` before calling a work "from" a window.

**Highlights.** With no query text, or `*`, results come in the museum's popularity order. The themes `Art Institute Icons` and `Essentials` are curated highlight sets, and adding `on_view_only` gives the ones in the galleries now.

**Provenance research.** Use `provenance_text` for a dealer or collector such as `Durand-Ruel`. A general query also finds credit lines and descriptions. To trace loans, use `exhibition_text` for a venue or show and check the returned work’s exhibition history. Narrow with `artist_id` or a year range, then read the `provenance` section (on by default) with artic_get_artworks, up to 100 ids per call. Request only the sections you will read: every section on 100 well-documented works comes to about 1.5 MB.

For works made before 1946 and acquired after 1932, start with `{"year_to":1945,"acquired_from":1933}`. Then use `{"year_to":1945,"acquisition_year":"unrecorded"}` to list the works that might also qualify. Keep the two groups separate. The museum gives no acquisition year for the second group. An acquisition range always excludes those works, so remove both bounds before asking for `unrecorded`.

Split either group by `provenance`. Use `recorded` to find text to read and `unrecorded` for records still to trace. Set `limit` to 0 to count each group. Read the text before treating a chain of ownership as complete. Search rows carry `main_reference_number`, so a query for an accession number such as `1942.51` shows which row is the exact match.

**Scholarship and museum writing.** Follow `publication_sections` from artic_get_artworks (`source: "catalogues"`) or search artic_search_catalogues directly across four sources: `catalogues` (default; accepts `query`, `artwork_id`, `publication_id`, including essays and letters with no artwork link), `digital_publications` (`query`, `publication_id`), `articles` (`query`), and `press_releases` (`query`). Always pass `id` with the matching `source` to artic_read_catalogue_section because ids repeat across sources. Original catalogue addresses can redirect to the museum’s [migration notice](https://www.artic.edu/digital-catalogue-migration-project), which links republished catalogues; use the API id to read the text (for artwork 14598, the URL ends in 135467 but the section id is 36702616178).

For catalogues, read the outline first. For the ground layers of Monet’s *The Beach at Sainte-Adresse*, use `{"id":36702616178,"part":"technical_report","find":"pinkish-beige"}`. Named parts and outlines exist only in `catalogues`; passing `part` on another source fails `invalid_part`, and non-catalogue records with no API copy return empty text with a notice pointing to `web_url` when available. Reuse a match’s `offset` with the same `id`, `source`, and (for catalogues) `part`, omitting `find`. Offsets count Unicode code points within that selection; a whole-section search gives whole-section offsets even if the hit names a part.

Artwork calls load up to 100 section references across all requested works with `include_related_media` on. Check notices for capped or failed loads. For print references, request `publication_history`. The artwork’s `catalogue` field holds catalogue raisonné references.

**Planning a visit.** Use artic_find_events for programs and artic_search_exhibitions for shows. For a family visit use `audience: "families"` (other values: `members`, `general_public`, `teens`, `researchers`, `educators`, `luminary`), and filter by `event_type` (`class`, `screening`, `special_event`, `talk`, `tour`) instead of relying on text alone; both match primary and alternate values and return `audiences` and `event_types` on each occurrence. Count repeat dates by occurrence id, or group them by `event_id`; identical descriptions for repeat rows of one `event_id` appear only on its first row on each page (disclosed in the notice). Read the booking note alongside the access flags: a program can be free for members and still require registration. Use `limit: 0` for current public and member hours alone. Read the closure note before projecting a weekday schedule onto a future holiday.

**Audio.** There are two separate sources:
- artic_get_artworks `related_media` lists the media the museum links to that artwork id (lectures, podcasts, audio stops, then text documents) as asset links, without transcripts. To find works with linked recordings, filter artic_search_artworks with `has_sound` (add `on_view_only` for the galleries now), then read `related_media`. A recording can concern a related work, not the one that links it.
- artic_search_audio_guide returns mobile-guide stops with full transcripts and MP3 links, but no artwork id.

To find stops for a work, search the guide with the work's title or the artist's surname and confirm each match from the transcript. A query can return stops about other works that only mention yours, and stop titles are often file codes. One work can have several stops, such as a commentary and a verbal-description track. A page holds 2 stops by default, each with its whole transcript, and up to 100 with `limit`, so raise `limit` to read up to 100 matching stops in one call. When going from stop to artwork, omit a trailing tour name such as `(The Essentials Tour)`. Keep parentheses in the actual title, as in `Stacks of Wheat (End of Day, Autumn)`.
