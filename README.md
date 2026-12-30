<div align="center">
  <h1>@cyanheads/art-institute-chicago-mcp-server</h1>
  <p><b>Search Art Institute of Chicago artworks, artists, exhibitions, audio, catalogues, events and hours via MCP. STDIO or Streamable HTTP.</b>
  <div>9 Tools • 1 Resource</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.6.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/art-institute-chicago-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/art-institute-chicago-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/art-institute-chicago-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/art-institute-chicago-mcp-server/releases/latest/download/art-institute-chicago-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22art-institute-chicago-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fart-institute-chicago-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://art-institute-chicago.caseyjhand.com/mcp](https://art-institute-chicago.caseyjhand.com/mcp)

</div>

---

## Overview

Search about 133,000 Art Institute of Chicago artworks, trace ownership and exhibition histories, and read scholarly catalogue entries. Plan a visit with gallery locations, audio-guide transcripts, upcoming events and current hours. No API key required.

### Tools

| Tool | Description |
|:---|:---|
| `artic_search_artworks` | Search artworks by text and filters (including height and width in whole cm), with facet counts and date or acquisition-year sorting |
| `artic_get_artworks` | Read up to 100 works with named credits, histories, IIIF images and rights, related media and catalogue references |
| `artic_search_artists` | Find artists, cultures, and organizations by name or id, with available Getty ULAN identifiers, life dates, artwork counts, and sample works |
| `artic_search_exhibitions` | Search past, current, and upcoming exhibitions by text, date, artwork id, or artist id, with linked scanned catalogues when available |
| `artic_search_audio_guide` | Search audio-guide stops by text: title, MP3 URL, and transcript |
| `artic_lookup_vocabulary` | List the values a search filter accepts, with artwork counts |
| `artic_search_catalogues` | Search scholarly catalogues, digital publications, museum articles and press releases by text, artwork or publication |
| `artic_read_catalogue_section` | Read a catalogue section, digital publication article, museum article or press release, and locate passages by phrase |
| `artic_find_events` | Find public programs by audience, event type, date and text, or check public and member hours |

### Resources

| Resource | Description |
|:---|:---|
| `artic://artworks/{id}` | One artwork record as JSON, with the API license text and description attribution |

`artic_get_artworks` returns the same record for clients that don't surface resources.

### Skills

| Skill | Description |
|:---|:---|
| `art-institute-chicago-guide` | Follow artist credits, filter by size, research provenance and exhibitions, count results past the search window, read catalogues and museum writing, match audio stops to works and filter visit schedules and reuse terms |

The server serves it over MCP as `skill://art-institute-chicago-guide/SKILL.md`; it also ships in `skills/` in the npm package and Docker image.

## Capability reference

Searches return up to 100 rows per page and vocabulary lookup returns up to 10,000 values. Defaults are 10 rows, 2 audio stops or 25 vocabulary values. By default, a larger integer `limit` gets the same page as the cap, with a notice showing both numbers. Set `AIC_CLAMP_LIMITS=false` to advertise and enforce those maxima.

Keep the same requested limit when following `next_page`. A page must start within the first 1,000 matches. The page that crosses match 1,000 returns the remaining rows. Vocabulary lookup continues with `next_offset` instead, and its `limit` may change between pages.

### `artic_search_artworks` <sub>tool</sub>

- `query` (every word must match, except common English words such as the and of and punctuation standing alone such as `&`, which are ignored; `"exact phrase"`, balanced curly double quotes and guillemets, `-exclude`, `water + lilies`, and `a | b` work; it needs a word or number, and `*` alone matches every artwork) plus filters `artist`, `artist_id`, `department`, `artwork_type`, `style`, `subject`, `classification`, `material`, `technique`, `theme`, `place_of_origin`, `gallery`, `year_from` / `year_to` (date-span overlap, negative for BCE), `acquired_from` / `acquired_to` (fiscal year of acquisition, inclusive; works with no recorded year never match), `acquisition_year` (`recorded` or `unrecorded`), `height_from` / `height_to` and `width_from` / `width_to` (positive whole centimetres ≥ 1, rounded down; diameter counts when height or width is absent; multi-measurement works match if any measurement fits, so height and width can come from different measurements; works without structured dimensions are excluded with a notice; inverted bounds fail with `invalid_dimension_range`), `provenance` (`recorded` or `unrecorded`: whether the record carries provenance text, not whether the provenance is complete), `public_domain_only`, `on_view_only`, `has_image` (a primary or an alternate image), and `has_sound` (linked sound recordings), combined with AND
- Restrict a phrase to one history with `provenance_text` or `exhibition_text`. Both support exclusions and OR. Each requires text in that field. Combining `provenance_text` with `provenance: "unrecorded"` fails with `conflicting_provenance`.
- Filter by one or more museum publishing levels. For fuller records without provenance text, use `{"publishing_level":["Web Cataloged","Web Everything"],"provenance":"unrecorded"}`. This excludes `Web Basic` and records of unknown level.
- The `artist` filter keeps the conjunction in `Pond and Pond`. `Adler and Sullivan` finds `Adler & Sullivan, Architects`. For separate credits, try one partner’s name. A whole credit like `Caron a Lille` also matches `Caron à Lille`. Select a particular credit with `artist_id`. A blank name leaves the filter unset. Punctuation alone fails with `artist_without_terms`.
- Up to 100 rows per page (default 10), within the first 1,000 matches; rows carry `main_reference_number` and, when recorded, `dimensions`, `acquisition_fiscal_year`, and `publishing_level`. `sort` is `relevance`, `date_asc`, `date_desc`, `acquired_desc` (recent acquisitions first), or `acquired_asc`; works missing the sorted field come last, and `sort_applied` reports `popularity` when relevance had no query text
- `facets` adds the top 15 values for any of 11 fields (the ten vocabularies and `artist`; `artist` counts every credited artist and rows carry `artist_id`); `limit: 0` returns counts only
- To review acquisitions since 1933, search with `acquired_from: 1933`, then replace that bound with `acquisition_year: "unrecorded"` for the works whose dates are unknown. Combining `unrecorded` with either acquisition bound fails with `conflicting_acquisition_year`.

---

### `artic_get_artworks` <sub>tool</sub>

- `ids` takes up to 1,000 entries (comma strings up to 100,000 characters); blanks and duplicates are dropped and artwork page URLs are read as ids. The first 100 are fetched; `sections` chooses from description and provenance (default), exhibition_history, publication_history, and catalogue, and is the size lever: every section on 100 well-documented works comes to about 1.5 MB
- Records return whole, in request order. `missing_ids` lists ids the museum doesn't have; `deferred_ids` lists ids past the first 100, to pass to the same tool again
- `artist_names` follows `artist_ids` when every id has a matching name. Use the paired values even if the display credit lists people in another order. `publishing_level` is present when recorded.
- `include_related_media` (default on) loads up to 100 each of the linked sound recordings (lectures, audio stops), text documents, and publication sections (catalogue references), in one extra request per kind linked; `description_attribution` appears whenever CC BY description text is returned, and `publication_license_text` with `publication_citation` whenever a record carries `publication_sections`
- Original catalogue addresses can redirect to the [migration notice](https://www.artic.edu/digital-catalogue-migration-project), which links republished volumes. Use `publication_sections[].id` to read the text.

---

### `artic_search_artists` <sub>tool</sub>

- `query` (all name words except common English stop words must match; it needs a word or number, and `*` alone matches every agent) or `ids`, not both; ids takes up to 1,000 entries (comma strings up to 100,000 characters) and the first 100 are fetched. Query mode adds `artists_only` (default `true`), `born_from` / `born_to`, and up to 100 agents per page
- Each agent carries `artwork_count`, up to three `sample_works` (the museum's highlights first), life years, and `alt_names`; ids mode reports `missing_ids` and `deferred_ids` to pass as ids in the next call
- `ulan_id` is the Getty ULAN identifier when the museum records one; coverage is sparse, and it is distinct from the museum `id` used by other tools

---

### `artic_search_exhibitions` <sub>tool</sub>

- `query`, `when` (`current`, `upcoming`, `past`, or the default `any`), `date_from` / `date_to` (`YYYY-MM-DD`, matched by run overlap), and exact `artwork_id` / `artist_id` filters, combined with AND; up to 100 per page within the first 1,000 matches. `query` ignores common English words such as the and of and punctuation standing alone such as `&`, needs a word or number, and treats `*` alone as every exhibition
- Relationship filters cover recorded museum links; absent links do not prove an artwork or artist never appeared in a show
- `sort` is `relevance`, `start_desc`, or `start_asc`, defaulting to relevance with a query and `start_desc` without; `status` is the museum's label and doesn't say whether a show is open (`when` does)
- A missing date is unrecorded, not a run that did not happen: a show with no closing date is past when marked `Closed`, else current from its opening, and a date window reads it as running on its opening date alone (`Closed`) or on from it; a show with only a closing date ran on that date alone, and one with no dates matches no window
- Rows carry dates, gallery, summary, web page, image, `artist_ids`, `artwork_count`, the listed works in museum order, and linked scanned catalogues or checklists in `documents` (`{ id, title, url }`, up to 400 unique document ids per call; absent when none load). Each `artworks` entry contains an `id` by default. Set `include_artwork_titles: true` to get `artworks[].title` where the museum supplies a matching title. Document titles are often file names, and linked files can carry rights beyond CC0.

---

### `artic_search_audio_guide` <sub>tool</sub>

- `query` is required and matches stop titles and transcripts (every word except common English words such as the and of and punctuation standing alone such as `&`, which are ignored; it needs a word or number, and `*` alone matches every stop); up to 100 whole stops per page (default 2)
- Each stop has `title`, `audio_url` (MP3), and `transcript` but no artwork id; every response carries `license_text` and `source_citation` (content is for noncommercial educational and personal use)
- When matching the stop to a work, omit a tour name such as `(The Essentials Tour)`. Keep parentheses that belong to the artwork title.

---

### `artic_lookup_vocabulary` <sub>tool</sub>

- `vocabulary` is one of `department`, `artwork_type`, `style`, `subject`, `classification`, `material`, `technique`, `theme`, `place_of_origin`, or `gallery`; optional `contains` substring (ignoring case and accents, so `applique` finds `appliqué (technique)`), `public_domain_only`, and up to 10,000 values per call (default 25), continued with `offset` and `next_offset`
- Values come back most common first with `artwork_count`, in the exact form the `artic_search_artworks` filter of the same name accepts; `filter_param` names that filter
- Both lookups and artwork filters ignore case, straight versus curly apostrophes, common dash variants and extra spaces. Accents still matter for whole values except in `place_of_origin`.

---

### `artic_search_catalogues` <sub>tool</sub>

- Choose `source`: `catalogues` (default; accepts `query`, `artwork_id`, `publication_id`), `digital_publications` (`query`, `publication_id`), `articles` (`query`), or `press_releases` (`query`). Supply at least one condition accepted by the chosen source; unsupported id filters fail with `unsupported_filter`. Text searches titles and full content, and all supplied filters apply together. Catalogue results include essays and letters without artwork links.
- Results carry `source`, `id`, `title`, and source-specific links (`author`, `publication_title`, `publication_id`, `artwork_id`, `accession`, `web_url`; article URLs are constructed as `https://www.artic.edu/articles/<id>`). Pass `id` together with the matching `source` to the reader because ids repeat across sources. For catalogues, the number at the end of the original URL can differ.

---

### `artic_read_catalogue_section` <sub>tool</sub>

- Pass `id` and `source` (`catalogues` by default) to read the first 20,000 Unicode code points of plain text. For `catalogues`, the response includes an outline and accepts `part` to read a named part; other sources have no named parts (passing `part` fails with `invalid_part`), and records with no API text return empty text with a notice. Follow `next_offset` with the same `id`, `source`, and (for catalogues) `part`, or change the page length with `limit`.
- For example, `{"id":36702616178,"part":"technical_report","find":"pinkish-beige"}` locates a passage about Monet’s ground layers. `find` searches from `offset` through the end of the selection, ignoring case, accents and quote and dash styles. Pass a match offset back without `find` to read from there.

---

### `artic_find_events` <sub>tool</sub>

- Filter by `audience` (`families`, `members`, `general_public`, `teens`, `researchers`, `educators`, `luminary`), `event_type` (`class`, `screening`, `special_event`, `talk`, `tour`), `query`, and inclusive Chicago dates `date_from` / `date_to` from today onward. For a family visit use `audience: "families"`. Each occurrence carries `audiences` and `event_types` when known.
- Dates of a recurring program share an `event_id`; identical descriptions for repeat rows of the same `event_id` appear once per page (on the first row of that `event_id`, with a notice). Read the booking note alongside ticket, registration and access flags. They can disagree.
- Use `limit: 0` for current weekday hours alone. Closed days omit times. Check the holiday note before applying the schedule to a later week.

---

### `artic://artworks/{id}` <sub>resource</sub>

- `{ artwork, license_text, description_attribution?, publication_license_text?, publication_citation?, notice? }` as `application/json`, where `artwork` is the `artic_get_artworks` record with its default sections, related media, and publication sections
- An unknown id fails as `artwork_not_found`; ids come from `artic_search_artworks`
- On protocol 2026-07-28, reads are private with a zero cache lifetime. If a linked record failed to load, reading again retries it.

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Art Institute-specific:

- Keyless access to the Art Institute of Chicago public API (`api.artic.edu/api/v1`); IIIF image URLs are built from each record (`url` at 843 px, or the source width when the source is narrower, for every image; `url_large` at 1686 px for public-domain sources at least that wide, which the museum may redirect to the 843 px `url`; a IIIF manifest for public-domain works), never fetched
- One shared request budget (default 50 per minute, up to five starts in six seconds). A record and its linked media can load in one burst. Transient failures retry within a 20-second deadline. The in-process cache keeps records for 6 hours, searches for 15 minutes and vocabularies for 24 hours.
- Artwork, exhibition and audio searches require all terms by default. When other terms remain, they ignore standalone punctuation such as `&` and common English words such as `the` and `of`, including `+the`. Quoted phrases keep their words. The museum ranks the results.
- Placeholder years in the museum's data (outside −8000 to 2100) are left out of output, year filters, and date sorts; `date_display` stays the authority. Date and acquisition sorts keep works with no value for the sorted field and list them last

Agent-friendly output:

- Rights travel with the data: `image.rights` (`public_domain` / `in_copyright`) on every image, with the 1686 px URL only where reuse is allowed and the source is at least that wide; the API's `license_text` verbatim; `description_attribution` when CC BY text is returned; `source_citation` on audio-guide, catalogue and visit results; `publication_license_text` and `publication_citation` with publication sections
- Partial results instead of failures: `artic_get_artworks` reports `missing_ids` and `deferred_ids`, and when a secondary lookup (related media, publication sections, alternate image widths, exhibition documents, digital publication titles, artist counts, event details or hours) fails, the primary records still return with a `notice` naming what is missing
- Paging that names the next move: `totalCount`, `has_more`, `next_page`, and a `notice` for the next page, the 1,000-match ceiling, or the filter to loosen after zero hits

## Data and licensing

The museum sets terms by content type. Artwork, artist, exhibition, audio, catalogue and visit results include the API’s `license_text`.

| Content | Terms |
|:---|:---|
| Artwork metadata, artists, exhibitions, vocabulary terms, related media and exhibition document titles and links | CC0; a linked file can carry other rights |
| Artwork `description` text | CC BY 4.0: credit the Art Institute of Chicago and cite the record's `web_url` |
| Artwork images | Reusable only for public-domain works (`image.rights: "public_domain"`, CC0); other images need a rights check |
| Scholarly catalogues, digital publications, museum articles and press releases | Noncommercial educational and personal use, with copyright notices kept and the source cited |
| Audio-guide content, events and hours | Noncommercial educational and personal use, with copyright notices kept and the source cited |

This server is an independent project and is not affiliated with or endorsed by the Art Institute of Chicago.

## Known limitations

- Only the first 1,000 matches of any search are reachable without an authenticated key. Broad questions need filters or facets.
- The API's limit of 60 requests a minute is per egress IP, so every client behind one IP shares it. A call that cannot start within its 20-second budget fails as `rate_limited`.
- Curatorial text is sparse: about 10% of artworks have a `description`, and about 73% carry no provenance text (97,960 of 133,375, 2026-11-24). `Web Basic` records lack provenance, exhibition history, publication history and inscriptions. About 1% of artists have a biography, and there is no nationality field, only `artist_display` prose.
- About 15 artworks carry placeholder years and about 4,900 carry no dates; neither matches a year filter.
- About a third of artworks (47,677 of 133,165, 2026-11-03) have no recorded acquisition fiscal year; they never match `acquired_from` / `acquired_to` and sort last by acquisition year.
- Structured size filters (`height_from`/`height_to`, `width_from`/`width_to`) match whole centimetres rounded down and exclude works without structured dimensions; multi-measurement works can satisfy height and width from different measurements.
- Some vocabulary titles are stored cut at 40 characters in the museum's data (`gelatin silver (developing-out-paper) pr`). Pass values as `artic_lookup_vocabulary` lists them.
- The API's firewall refuses any request whose text contains markup such as `<script>`; the call fails as `request_blocked`.
- About 4% of exhibitions list their artworks. 650 of 6,262 have no recorded closing date (2026-11-03); the date filters read those as described above. Exhibition `documents` load up to 400 unique ids per call, often carry file-name titles, and link to files that can carry rights beyond CC0.
- Audio-guide stops have no artwork link. Some titles are file names, and some transcripts are in Spanish.
- Filtering `artic_find_events` by `audience` or `event_type` stops if more than 1,000 upcoming events match the filter, the API's search window limit.
- Image URLs can stop resolving when the museum unpublishes or replaces an image, and relevance order follows the museum's ranking, which may shift.

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http art-institute-chicago-mcp-server https://art-institute-chicago.caseyjhand.com/mcp
```

Every caller of the hosted instance shares one `api.artic.edu` request budget of 50 requests a minute. For sustained use, run your own instance.

Or run it locally:

```sh
claude mcp add art-institute-chicago-mcp-server -- npx -y @cyanheads/art-institute-chicago-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "art-institute-chicago-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/art-institute-chicago-mcp-server"]
    }
  }
}
```

No API key or account is needed. The Art Institute API asks clients to identify themselves: set `AIC_CONTACT` to an email or URL the museum can reach (see [Configuration](#configuration)). For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `AIC_CONTACT` | Email or URL the museum can reach, sent in the `AIC-User-Agent` header. Printable ASCII only; the server refuses to start otherwise. Set your own for any deployment. | `https://github.com/cyanheads/art-institute-chicago-mcp-server` |
| `AIC_REQUESTS_PER_MINUTE` | Outbound requests per minute to `api.artic.edu`, 1–600. Stays under the API's published limit of 60; raise it only if the museum grants a higher one. | `50` |
| `AIC_CLAMP_LIMITS` | Cap oversized integer limits with a notice. Set `false` to reject requests above 100 search rows or 10,000 vocabulary values. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. Overrides the server's declared posture. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<app-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for every server setting and the common framework overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/art-institute-chicago-mcp-server.git
  cd art-institute-chicago-mcp-server && bun install
  cp .env.example .env   # set AIC_CONTACT
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -e AIC_CONTACT=you@example.com -p 3010:3010 ghcr.io/cyanheads/art-institute-chicago-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/art-institute-chicago-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "-e", "AIC_CONTACT=you@example.com", "ghcr.io/cyanheads/art-institute-chicago-mcp-server:latest"]`. To build locally, `docker build -t art-institute-chicago-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point: registers the tools and resource, sets the server instructions, and starts and stops the API service. |
| `src/config` | Zod validation for `AIC_CONTACT`, `AIC_REQUESTS_PER_MINUTE` and `AIC_CLAMP_LIMITS`. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`) and shared artwork and catalogue output schemas. |
| `src/mcp-server/resources` | The `artic://artworks/{id}` resource. |
| `src/services/aic` | Shared HTTP client, search queries, HTML conversion, image URLs and museum records. |
| `skills/` | The published `art-institute-chicago-guide` Agent Skill, served over MCP. |
| `tests/` | Unit and integration tests, mirroring the `src/` structure. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, `ctx.enrich` for paging and notices
- Register new tools and resources in the barrels under `src/mcp-server/*/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
