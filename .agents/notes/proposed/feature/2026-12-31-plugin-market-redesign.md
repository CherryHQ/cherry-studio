# Agent Note: One plugin market for MCP servers and plugins

Status: proposed

English | [中文](2026-12-31-plugin-market-redesign.zh.md)

## Problem

A user who wants Cherry Studio to read web pages or manage branches must first know how the tool is packaged, because Extensions keeps MCP servers and plugins apart, both in Installed and in Get More.

The MCP list is compiled into the app. Adding a server or correcting an address waits for an app release. The list has no categories, and its order only separates presets that need configuration from those that do not.

## Current behavior and evidence

| Concern | Today |
| --- | --- |
| Sidebar | [ExtensionsLayout](../../../../src/renderer/pages/extensions/ExtensionsLayout.tsx) lists Skills, MCP, Plugins and Agents, and each switches between Installed and Get More. Extensions opens on installed Skills. |
| Get More | [MarketplacePage](../../../../src/renderer/pages/marketplace/MarketplacePage.tsx) shows one catalog for each of the four. |
| MCP entries | [PRESET_MCP_SERVERS](../../../../src/shared/data/presets/mcpServers.ts) holds them. `POST /mcp-servers/install-preset` installs one and activates only the presets that need no setup. |
| Plugin entries | `plugin.official.list` reads the signed official catalog, as decided in [official plugin discovery](../../implemented/feature/2026-12-30-official-plugin-discovery.md). |
| Installed items | MCP and Plugins have separate management pages, as decided in [the Extensions Center](../../implemented/feature/2026-12-13-extensions-center.md). |
| Skills | The [skill marketplace](../../implemented/feature/2026-11-07-skill-marketplace.md) reads a hosted catalog and keeps the last result for offline use. |
| Usage | [AnalyticsService](../../../../src/main/services/analytics/AnalyticsService.ts) reports app launches and token usage with consent. It reports no tool calls. |

## Bounded context and domain model

- A **catalog entry** describes something a user can add. Its public `id` never changes and is its identity in the catalog, on an installed server and in call counts.
- An **install descriptor** says how to add the entry. It has three kinds: `remote` (an HTTPS MCP address), `builtin` (the name of a preset in the app, with optional **variants** for editions such as a region) and `official` (an ID in the signed official catalog).
- A **category** is one of four purposes: `dev-data`, `notes-files`, `creative-marketing`, `search-research`. An entry without a category is listed only under All.
- A **confirmation list** names the tools of an entry that must ask the user before they run. `*` stands for all of its tools.
- A **resident entry** ships with the app and stays listed when the hosted catalog does not mention it. `mcp-auto-install` is the only one.
- A **held entry** is a preset that the app can still run but does not offer for new installs. Dify Knowledge and DiDi are held.
- A **pinned rank** is a position chosen by a person. A **call count** is the number of successful calls in the last seven days, or null when there is not enough data.
- An **installed item** is an MCP server row or an installed plugin. It exists without the catalog.

"Plugin" in the UI covers MCP servers and installable plugins. In code, `plugin` keeps its existing meaning of an installable package.

## Ownership and boundaries

| Concern | Owner |
| --- | --- |
| Hosted entries, categories, pinned ranks, confirmation lists, call totals | The public catalog service that already hosts Skills |
| Built-in entries and their fallback order | A shared preset in the app |
| Environment variables and arguments that a preset asks for | The app's own preset. The service does not name them |
| Fetching, validating and remembering the hosted catalog, and adding resident entries | Main process, behind `plugin.marketplace.list` |
| Installing a `remote` or `builtin` entry | Main process, behind `plugin.marketplace.install` |
| Joining installed items, filtering, ordering and presentation | Renderer market page |
| Installed MCP servers | `McpServerService`, through DataApi |
| Official packages, permissions and updates | The existing signed catalog and `PluginManagerService` |
| Call counting and consent | `AnalyticsService` |

The renderer never requests the catalog service itself. The catalog service never supplies a command, a package URL or a secret.

## Invariants

- A hosted entry cannot make the app run a local command. The only outcomes are an MCP connection to an HTTPS address on a public host name, a preset that the app ships, or a package from the signed official catalog.
- An entry with an unknown kind, an address that is not HTTPS, or an unknown preset name is dropped. It never hides the valid entries. Unknown fields are ignored, and an unknown category counts as none.
- The renderer installs by entry `id`. Main looks the entry up in its own validated copy, so the renderer cannot supply an address.
- A confirmation list only adds confirmations. It never turns off one that the app or the user requires. The user can turn off any confirmation that the list asks for, and no catalog change turns it back on.
- The number shown on an entry is the number that orders it. When it is null, no number is shown.
- Pinned entries keep their position in the full list regardless of call counts. In a filtered or searched list they come first.
- An installed item never disappears because its catalog entry did. It keeps the last confirmation list it received.
- A resident entry never disappears because the hosted catalog replaced the built-in list.
- A call count contains a catalog ID and a number. It never contains a tool name, an argument, a result, a server address or the name of a user-defined server.
- Nothing is counted without data-collection consent, and withdrawing consent discards counts that were not sent.

## Lifecycle, failure, and recovery

1. Opening Plugins → Get More shows the last successful catalog at once, or the built-in entries when there is none, and requests the hosted catalog in the background.
2. A failed, empty or invalid response keeps what is on screen and the stored result. The next opening tries again.
3. Installing a remote entry asks for the parameters it declares, then creates one MCP server that remembers the entry `id` and its confirmation list. A second install returns the existing server.
4. If a new server cannot connect, it stays installed and shows the existing connection error. The user can correct it or remove it.
5. Every successful catalog request also updates the confirmation lists of installed servers. The app makes one such request after launch when a server from the catalog is installed, so a later change does not wait for the user to open the market.
6. Counts are collected in memory and sent every few minutes and on a normal quit. A crash loses the unsent counts, which is acceptable for a popularity signal.

## Falsifiable assumptions and revisit conditions

- The catalog stays small enough to load completely (hundreds of entries). Revisit with server-side search if loading needs more than a few requests.
- Four purposes cover most entries. Revisit if more than half of the published entries have no category.
- Users who consent represent the rest well enough to rank a list. Revisit if the order visibly favors one platform or language.

## Alternatives considered

- **Keep MCP and Plugins as separate tabs.** Rejected because the split describes packaging, not purpose.
- **Regroup the sidebar into Discover and My extensions.** Rejected because the switch from #31438 already separates finding from managing, and moving both again would make people relearn the page.
- **Let the hosted catalog describe local commands.** Rejected because a compromised service could then run code on user machines.
- **Move official plugins to the hosted catalog.** Rejected because the signed catalog already verifies package bytes and permissions.
- **Make catalog confirmations mandatory.** Rejected because the user decides the approval of every other MCP tool. An entry that is not trustworthy should be withdrawn instead.
- **Rank by downloads or installs.** Rejected because MCP servers have no download, and an install says little about use.
- **Report each call as an event.** Rejected because an Agent can make thousands of calls, and one count per entry carries the same information.
- **Cap counts in the app.** Rejected because changing the cap would need a release. The service applies the cap of 100 calls per person, day and entry.

## Proposal

**Navigation**: the sidebar keeps the structure from #31438, with one entry for each kind and the switch between Installed and Get More. MCP joins Plugins, and the order becomes Plugins, Skills, Agents. Extensions opens on Plugins → Get More.

**Get More** has a search field and an add menu on every page. The Plugins list merges MCP entries and official plugins, with the four categories as filters and a choice between popularity and name order. While no entry has a count, the first order is labelled Recommended and follows the built-in positions. Git and GitHub have pinned ranks. Entries with a brand logo show it. Other plugins and skills use a white line icon on a colored tile.

An entry that needs a key asks for it while installing. Entries for the same product in two regions share one card, and the install dialog offers the choice.

**Installed** has one page for plugins. It lists MCP servers and plugins together, one item per row at a fixed readable width, separated by spacing instead of lines. Installed items come first, then built-in plugins. `/app/marketplace/mcp` opens this page filtered to MCP servers. The type filter, import, export, manual order and protocol install requests keep working there.

**Other sources** for MCP servers move from a second-level tab to the Custom menu. Their address does not change.

**Hosted catalog**: main reads `GET /api/plugins` page by page, validates each entry separately and keeps the last successful result in its persistent cache. The service answers `{ items, pagination: { total, limit, offset, hasMore } }` and accepts at most 100 entries per page. The app uses these fields of an item:

| Field | Meaning |
| --- | --- |
| `id` | Public identity of the entry |
| `name`, `description` | `{ zh, en }`. `en` may be null, and the Chinese text is then shown |
| `icon`, `docUrl` | HTTPS addresses, or null |
| `category` | One of the four purposes, or null |
| `install` | `remote`: `type`, `url`, `auth`, `params`. `builtin`: `name`, `auth`, `variants`. `official`: `pluginId` |
| `install.params` | For `remote` only: `{ in: "query" or "header", key, label, required }` |
| `confirmTools` | Raw MCP tool names, `["*"]` for all tools, or an empty list |
| `pinnedRank`, `calls7d` | A one-based position or null, and a count or null |

The app loads the complete list and filters it locally with the same order rules as the service.

MCP servers gain two nullable columns: the marketplace ID and the confirmation list. The confirmation list is stored on the server instead of being read from the cache, because the cache can be cleared and an entry can be withdrawn.

**Confirmations**: a tool on the list asks before every run by default. The user can turn this off for a single tool with Auto Approve in the server's tool settings. That choice is stored separately and wins, and a catalog change never edits it. Resetting it follows the catalog again. When the catalog adds a tool, the next successful request applies it to installed servers. When it removes one, only the catalog's requirement ends.

**Resident and held entries**: the hosted catalog replaces the built-in list, except that main appends each resident entry whose preset the catalog does not list. `mcp-auto-install` therefore stays available. Held entries are missing from the built-in list and appear only if the hosted catalog lists them. Servers that people already added keep working in both cases.

**Call counts**: after a successful MCP tool call, main adds one to the entry of that server if it came from the catalog. `AnalyticsService` sends `plugin_call` with the ID and the count.

This proposal replaces two decisions when it ships: the separate MCP and Plugins entries, and opening on installed Skills, in the [Extensions Center](../../implemented/feature/2026-12-13-extensions-center.md), and the separate MCP and Plugins tabs in the [skill marketplace](../../implemented/feature/2026-11-07-skill-marketplace.md) and [official plugin discovery](../../implemented/feature/2026-12-30-official-plugin-discovery.md) notes. Their source, trust, install and review rules stay in force.

## Compatibility and migration

- Existing routes, search parameters and protocol links keep working. `type=mcp` opens Plugins.
- The new columns are nullable, and existing servers keep null. A preset is matched to its entry by name, so installed presets need no backfill. They receive a confirmation list with the next successful request.
- Older app versions ignore the hosted catalog.
- Agent entries and their install flow do not change.

## Acceptance criteria

- AC1 — Extensions opens on Plugins → Get More, which lists MCP entries and official plugins together, and Skills and Agents keep their existing actions (verification: renderer)
- AC2 — Each category shows only its own entries, and an entry without a category appears only under All (verification: renderer)
- AC3 — Pinned entries keep their position in the full list and lead a filtered one, other entries follow the call count that is displayed, and no number appears while counts are missing (verification: unit)
- AC4 — Plugins → Installed lists MCP servers and plugins on one page with one item per row, and existing MCP links, filters, import, export, order and install requests work from it (verification: renderer)
- AC5 — When the hosted catalog fails or returns invalid data, the last successful result or the built-in entries remain usable (verification: unit)
- AC6 — A hosted entry can only produce an HTTPS MCP connection, a preset in the app or a signed official plugin, and any other entry is dropped (verification: unit)
- AC7 — Installing a remote entry collects its declared parameters, creates one server linked to the entry and shows the entry as installed afterwards (verification: renderer)
- AC8 — With consent, successful calls are reported as an entry ID and a count, and without consent nothing is counted or sent (verification: unit)
- AC9 — Tools on a confirmation list ask before they run on new and existing installs, later catalog changes apply on the next request, and the user can turn a confirmation off for good (verification: unit)
- AC10 — `mcp-auto-install` stays listed when the hosted catalog omits it, and Dify Knowledge and DiDi are not offered unless the hosted catalog lists them (verification: unit)

## Risks

- A remote server published in the catalog can later change its behavior. Its tools still follow the existing MCP approval rules, and the service can withdraw the entry.
- Users who know the MCP page must find it under Plugins. The old address, settings search and doctor links lead to the filtered page.
- The merged page touches files that other open changes also edit. Each layer stays small, and the Agents catalog is left alone.
- **Needs coordination:** #24659 proposes retiring the Dify Knowledge, DiDi, Brave Search, flomo, QVeris and Nowledge Mem presets. This Spec still lists the last four. If that proposal is accepted, their entries must become `remote` entries or leave the catalog, and the two held presets go away. This Spec does not change that proposal.
- Call counts extend what analytics reports. That layer must not merge before the privacy policy is confirmed to cover it.
