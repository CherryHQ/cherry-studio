# Agent Note: One plugin market for MCP servers and plugins

Status: proposed

English | [中文](2026-12-31-plugin-market-redesign.zh.md)

## Problem

A user who wants Cherry Studio to read web pages or manage branches must first know how the tool is packaged, because Discover keeps MCP servers and plugins in separate tabs. My extensions repeats that split on two pages.

The MCP list is compiled into the app. Adding a server or correcting an address waits for an app release. The list has no categories, and its order only separates presets that need configuration from those that do not.

## Current behavior and evidence

| Concern | Today |
| --- | --- |
| Discover | [MarketplacePage](../../../../src/renderer/pages/marketplace/MarketplacePage.tsx) opens on Skills, followed by Agents, MCP and Plugins. |
| MCP entries | [PRESET_MCP_SERVERS](../../../../src/shared/data/presets/mcpServers.ts) holds them. `POST /mcp-servers/install-preset` installs one and activates only the presets that need no setup. |
| Plugin entries | `plugin.official.list` reads the signed official catalog, as decided in [official plugin discovery](../../implemented/feature/2026-12-30-official-plugin-discovery.md). |
| Installed items | [ExtensionsLayout](../../../../src/renderer/pages/extensions/ExtensionsLayout.tsx) links to separate MCP and Plugins pages, as decided in [the Extensions Center](../../implemented/feature/2026-12-13-extensions-center.md). |
| Skills | The [skill marketplace](../../implemented/feature/2026-11-07-skill-marketplace.md) reads a hosted catalog and keeps the last result for offline use. |
| Usage | [AnalyticsService](../../../../src/main/services/analytics/AnalyticsService.ts) reports app launches and token usage with consent. It reports no tool calls. |

## Bounded context and domain model

- A **catalog entry** describes something a user can add. Its public `id` never changes and is its identity in the catalog, on an installed server and in call counts.
- An **install descriptor** says how to add the entry. It has three kinds: `remote` (an HTTPS MCP address), `builtin` (names of presets in the app) and `official` (an ID in the signed official catalog).
- A **category** is one of four purposes: `dev-data`, `notes-files`, `creative-marketing`, `search-research`. An entry without a category is listed only under All.
- A **pinned rank** is a position chosen by a person. A **call count** is the number of successful calls in the last seven days, or null when there is not enough data.
- An **installed item** is an MCP server row or an installed plugin. It exists without the catalog.

"Plugin" in the UI covers MCP servers and installable plugins. In code, `plugin` keeps its existing meaning of an installable package.

## Ownership and boundaries

| Concern | Owner |
| --- | --- |
| Hosted entries, categories, pinned ranks, call totals | The public catalog service that already hosts Skills |
| Built-in entries and their fallback order | A shared preset in the app |
| Fetching, validating and remembering the hosted catalog | Main process, behind `plugin.marketplace.list` |
| Merging, filtering, ordering and presentation | Renderer market page |
| Installed MCP servers | `McpServerService`, through DataApi |
| Official packages, permissions and updates | The existing signed catalog and `PluginManagerService` |
| Call counting and consent | `AnalyticsService` |

The renderer never requests the catalog service itself. The catalog service never supplies a command, a package URL or a secret.

## Invariants

- A hosted entry cannot make the app run a local command. The only outcomes are an MCP connection to a public HTTPS address, a preset that the app ships, or a package from the signed official catalog.
- An entry with an unknown kind, an address that is not HTTPS, or an unknown preset name is dropped. It never hides the valid entries.
- The number shown on an entry is the number that orders it. When it is null, no number is shown.
- Pinned entries keep their position regardless of call counts.
- An installed item never disappears because its catalog entry did.
- A call count contains a catalog ID and a number. It never contains a tool name, an argument, a result, a server address or the name of a user-defined server.
- Nothing is counted without data-collection consent, and withdrawing consent discards counts that were not sent.

## Lifecycle, failure, and recovery

1. Opening Discover shows the last successful catalog at once, or the built-in entries when there is none, and requests the hosted catalog in the background.
2. A failed or invalid response keeps what is on screen. The refresh action retries.
3. Installing a remote entry asks for the parameters it declares, then creates one MCP server that remembers the entry `id`. A second install opens the existing server.
4. If a new server cannot connect, it stays installed and shows the existing connection error. The user can correct it or remove it.
5. Counts are collected in memory and sent every few minutes and on a normal quit. A crash loses the unsent counts, which is acceptable for a popularity signal.

## Falsifiable assumptions and revisit conditions

- The catalog stays small enough to load completely (hundreds of entries). Revisit with server-side search if loading needs more than a few requests.
- Four purposes cover most entries. Revisit if more than half of the published entries have no category.
- Users who consent represent the rest well enough to rank a list. Revisit if the order visibly favors one platform or language.

## Alternatives considered

- **Keep MCP and Plugins as separate tabs.** Rejected because the split describes packaging, not purpose.
- **Let the hosted catalog describe local commands.** Rejected because a compromised service could then run code on user machines.
- **Move official plugins to the hosted catalog.** Rejected because the signed catalog already verifies package bytes and permissions.
- **Rank by downloads or installs.** Rejected because MCP servers have no download, and an install says little about use.
- **Report each call as an event.** Rejected because an Agent can make thousands of calls, and one count per entry carries the same information.
- **Cap counts in the app.** Rejected because changing the cap would need a release. The service applies the cap of 100 calls per person, day and entry.

## Proposal

**Discover** opens on Plugins, followed by Skills and Agents. The Plugins list merges MCP entries and official plugins, with the four categories as filters and a choice between popularity and name order. While no entry has a count, the first order is labelled Recommended and follows the built-in positions. Git and GitHub have pinned ranks. Entries with a brand logo show it. Other plugins and skills use a white line icon on a colored tile.

An entry that needs a key asks for it while installing. Entries for the same product in two regions share one card, and the install dialog offers the choice.

**My extensions** has Agents, Skills and Plugins. The Plugins page lists MCP servers and plugins together, one item per row at a fixed readable width, separated by spacing instead of lines. Installed items come first, then built-in plugins. `/app/marketplace/mcp` opens this page filtered to MCP servers. The type filter, import, export, manual order and protocol install requests keep working there.

**Other sources** for MCP servers move from a second-level tab to the Custom menu. Their address does not change.

**Hosted catalog**: main reads `GET /api/plugins` page by page, validates each entry separately and keeps the last successful result in its persistent cache. MCP servers gain a nullable marketplace ID column.

**Call counts**: after a successful MCP tool call, main adds one to the entry of that server if it came from the catalog. `AnalyticsService` sends `plugin_call` with the ID and the count.

This proposal replaces two decisions when it ships: the separate MCP and Plugins pages in the [Extensions Center](../../implemented/feature/2026-12-13-extensions-center.md), and the separate MCP and Plugins tabs in the [skill marketplace](../../implemented/feature/2026-11-07-skill-marketplace.md) and [official plugin discovery](../../implemented/feature/2026-12-30-official-plugin-discovery.md) notes. Their source, trust, install and review rules stay in force.

## Compatibility and migration

- Existing routes, search parameters and protocol links keep working. `type=mcp` opens Plugins.
- The new column is nullable, and existing servers keep null. A preset is matched to its entry by name, so installed presets need no backfill.
- Older app versions ignore the hosted catalog.
- Agent entries and their install flow do not change.

## Acceptance criteria

- AC1 — Discover opens on Plugins and lists MCP entries and official plugins together, and the Skills and Agents tabs keep their existing actions (verification: renderer)
- AC2 — Each category shows only its own entries, and an entry without a category appears only under All (verification: renderer)
- AC3 — Pinned entries keep their position, other entries follow the call count that is displayed, and no number appears while counts are missing (verification: unit)
- AC4 — My extensions lists MCP servers and plugins on one page with one item per row, and existing MCP links, filters, import, export, order and install requests work from it (verification: renderer)
- AC5 — When the hosted catalog fails or returns invalid data, the last successful result or the built-in entries remain usable (verification: unit)
- AC6 — A hosted entry can only produce an HTTPS MCP connection, a preset in the app or a signed official plugin, and any other entry is dropped (verification: unit)
- AC7 — Installing a remote entry collects its declared parameters, creates one server linked to the entry and shows the entry as installed afterwards (verification: renderer)
- AC8 — With consent, successful calls are reported as an entry ID and a count, and without consent nothing is counted or sent (verification: unit)

## Risks

- A remote server published in the catalog can later change its behavior. Its tools still follow the existing MCP approval rules, and the service can withdraw the entry.
- Users who know the MCP page must find it under Plugins. The old address, settings search and doctor links lead to the filtered page.
- The merged page touches files that other open changes also edit. Each layer stays small, and the Agents catalog is left alone.
- Call counts extend what analytics reports. That layer must not merge before the privacy policy is confirmed to cover it.
