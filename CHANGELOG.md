# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-12-29 · ⚠️ Breaking

Search and read digital publications, museum articles, and press releases, filter artworks by height and width, link scanned exhibition catalogues, filter events by audience and type, and pin search paging to one shard.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-12-28

Search and read scholarly catalogues, trace artwork histories and plan a museum visit with public events and weekly hours.

## [0.4.3](changelog/0.4.x/0.4.3.md) — 2026-12-25

Artwork searches distinguish Pond and Pond from Clayton Pond while still finding Currier & Ives by typing Currier and Ives.

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-12-16

Image URLs request the source width when a source is narrower than 843 px, so they serve instead of returning 403; titles with a word beside a parenthesis and artist names such as Will Wilson search correctly; concurrent identical requests share one upstream fetch.

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-12-15

Vocabulary lookups page up to 10,000 values with offset, artwork searches filter by linked sound recordings and count works with only alternate views as having images, queries with no searchable word are refused, and multi-line fields keep their line breaks.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-12-14 · ⚠️ Breaking

Find artworks with no recorded acquisition year. Exhibition searches now return linked artwork IDs by default and titles on request.

## [0.3.2](changelog/0.3.x/0.3.2.md) — 2026-11-25

Links each artwork to the museum's online scholarly catalogue entries and text documents, adds a provenance recorded or unrecorded filter, returns the page that crosses match 1,000, reads numbers and booleans sent as strings, and keeps site-relative links in museum HTML. Moves to mcp-ts-core 0.13.22.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-11-03

Raises every search cap to the API's 100-row maximum and artic_get_artworks to 100 ids, adds acquisition fiscal years with acquired filters and sorts and four more facets, and fixes stop words emptying searches, exhibitions and works with missing dates dropping out, and HTML or URLs in artwork text.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-10-28

Publishes the art-institute-chicago-guide Agent Skill over MCP as skill://art-institute-chicago-guide/SKILL.md, points exhibition lookups at an artwork's exhibition_history, and moves to mcp-ts-core 0.13.18, which fixes a per-request HTTP memory leak under Bun.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-10-25

Catalog text renders literally in Markdown, image fields render as images, and HTTP defaults to stateless when MCP_SESSION_MODE is unset.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-10-13 · ⚠️ Breaking

Collection relationships, Getty ULAN identifiers, and bounded reads with exact continuation.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-10-01

Material, technique, and theme filters on artic_search_artworks, full search totals for quoted and numeric queries, long searches sent as POST instead of failing, and accented or decomposed text that now matches in filters, contains, and free text.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-09-30

First published release — six tools and an artwork resource over the Art Institute of Chicago public API: artwork search and full records, artists, exhibitions, audio guides, and filter vocabularies, paced under the museum's rate limit.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-09-29

Unpublished project scaffold from @cyanheads/mcp-ts-core — no package was released under this version.
