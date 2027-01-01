# Agent Note: Settings topics for official plugins

Status: proposed

English | [中文](2026-12-30-plugin-settings-topics.zh.md)

## Problem

An official plugin with many settings gets one long page. Its own fields, skills, MCP servers, host access and package information all follow each other. A person who wants to change one thing has to scroll past everything else, and nothing on the page says what is currently set. Live interpretation is the first plugin that needs a short first page and one page per topic.

## Current behavior and evidence

- [PluginSettingsDetail](../../../../src/renderer/pages/extensions/plugins/PluginSettingsDetail.tsx) renders every part of a plugin on one route. [OfficialPluginSettings](../../../../src/renderer/pages/extensions/plugins/OfficialPluginSettings.tsx) puts the update check in the header, a pending update above the plugin's own fields and host access in a collapsed section near the bottom.
- The [surface declaration](../../../../src/shared/utils/pluginSurfaces.ts) accepts up to 64 fields that `sectionKey` can group under a heading. It has no notion of a page. A field is a switch, a text box, a number box or a select, and its description is always a line of text.
- The first segment under `/app/marketplace/plugins/` is the plugin. Nothing below it is addressable, so a link cannot point at a group of settings.
- The [extensions sidebar](../../../../src/renderer/pages/extensions/ExtensionsLayout.tsx) always lists the extension center's own destinations.
- A package can report account status through `readStatus`. It has no way to say what a group of settings is currently set to.

## Bounded context and domain model

| Concept | Meaning |
| --- | --- |
| Settings topic | A named group of settings with its own address. The plugin declares its ID, title and icon. It is unrelated to a conversation topic. |
| Entry | One row of settings. It belongs to one topic, or to the first page when it names none. |
| Control | How the host draws an entry. The host owns the list of controls. |
| Topic value | A short text that says what a topic is currently set to. It may carry the reason why the topic needs attention. |
| First page | The page of a plugin that declares topics. It holds the update check, the entries without a topic, then a row per topic, then the Permissions row. |
| Permissions page | A page the host adds to every plugin with topics. It holds host access, skills, MCP servers and package information. |

An entry either stores a value in the plugin's settings and has a key, or uses a control whose value Cherry holds and has no key.

## Ownership and boundaries

| Owner | Decides |
| --- | --- |
| Plugin package | Which topics exist, their order, titles and icons, which entries belong to them, the topic values and the reasons for attention |
| Host contract | Which controls exist, which options each accepts and which declarations are valid |
| Host pages | Layout, navigation, focus, the update check, the Permissions page, saving, resetting and every pixel |

The [surface contract](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md) stands: a package sends data and only the host constructs components. Topics extend the settings part of that declaration. [Package activation and consent](../../implemented/architecture/2026-12-28-plugin-host-extensions.md) are unchanged.

## Invariants

1. Only a signed official package can declare topics, controls or tooltip descriptions. The [third-party manifest](../../../../src/shared/utils/pluginManifest.ts) refuses these fields.
2. A topic ID is unique within the plugin. `permissions` belongs to the host. An entry can only name a declared topic.
3. An entry with a key stores its value in the plugin's settings, whichever control draws it. An entry without a key never writes to the plugin's settings.
4. A plugin without topics keeps today's page, address and sidebar.
5. A failure to read topic values never hides a topic or blocks its page.
6. Updates and permissions stay reachable for every official plugin from the catalog, whether it is on, off or faulted. The update check has the same place for all of them, at the top of the plugin's page. A built-in plugin has none, because it updates with Cherry Studio.

## Lifecycle, failure, and recovery

Topics live as long as the publication that declares them. The registry withdraws the publication when the plugin is switched off, fails or is replaced.

| Event | Result |
| --- | --- |
| Plugin is switched off or fails | The plugin's page shows today's layout with updates and permissions. An open topic page returns to it. |
| Link or reload opens a topic before the plugin has started | The page shows a loading state until the plugin has published or settled as off or failed. |
| Plugin restarts, for example after an update or a changed permission | The plugin's page and the Permissions page stay open with their dialogs and focus. A topic page shows the loading state. The sidebar keeps its list until the topics are back. |
| Topic does not exist, for example after an update removed it | The address is replaced by the plugin's page. |
| Reading topic values fails or arrives from an earlier activation | Rows show their names only. The next read can recover. |
| Declaration is invalid | The host rejects the publication before any part of it becomes visible. |

Topic values are read when a page that shows them opens. They are read again after a setting is saved, after an event from the same plugin and after the publication resets.

## Falsifiable assumptions and revisit conditions

- A flat list of topics is enough. Revisit if an official plugin needs a page inside a topic.
- The host can list its controls in one place. Revisit if two plugins need the same control with different behavior.
- A short text is enough to describe a topic's values. Revisit if a plugin needs to act from a topic row.
- Only official plugins need topics. Opening them to third-party packages is a separate decision.

## Alternatives considered

- **Give the plugin a WebView for its settings.** It would draw its own pages, and it would also have to rebuild Cherry's controls, focus, theme and translations. The result would drift from every other settings page.
- **Collapse `sectionKey` groups on one page.** It adds no contract. It also gives no address, no current values and no room for permissions elsewhere.
- **Move permissions and updates to their own page for every plugin.** It would be consistent, but it changes pages that work today and hides updates one level deeper for plugins with two settings.
- **Put the update check on the Permissions page.** It would keep the first page shorter. The same button would then sit in two different places, depending on whether a plugin has topics.
- **Let a package register React components.** It breaks the surface contract.
- **Compute topic values in the host from the saved settings.** It fails for values the plugin does not store, such as a missing model or a microphone permission.

## Proposal

### Declaration

`settings` in the surface declaration gains `topics`, and each entry in `schema` gains three optional fields:

| Field | Meaning |
| --- | --- |
| `topics[]` | `id`, `titleKey` and `icon`, in display order. 1 to 16 topics. |
| `topic` | The topic an entry belongs to. |
| `descriptionStyle` | `text` (default) or `tooltip`. With `tooltip` the label gets an info icon that shows the description on hover, keyboard focus and click. |
| `control` | A control from the host's list. Without it the entry keeps the control that its `type` implies. |

The first controls reuse existing Cherry components:

| `control.kind` | Entry | Options |
| --- | --- | --- |
| `slider` | `number` with a key | `min`, `max`, optional `step` |
| `segmented` | `select` with a key | none, it draws the entry's `options` |
| `settings-link` | no key, no type | `page`: `local-models` or `providers` |

A later control adds one variant to the declaration and one component in the host. The host does not offer a way to register controls at run time.

`SurfaceProvider.readTopics(locale, signal)` returns a value for any subset of the topics: `{ label?, attention? }`. A value for a topic that was not declared is dropped. A declaration without topics cannot provide `readTopics`.

The host SDK version becomes `1.2.0`, because older hosts reject unknown fields. A package that declares topics requires `^1.2.0`.

### Pages

The route `/app/marketplace/plugins/$pluginId/$topicId` addresses a topic. The plugin's route keeps its component mounted across its topics, so settings load once and a save in progress completes.

- **First page.** The header shows the name, version, official badge, update check, switch and menu. A pending update or a fault is reported right below it. Then come the plugin's own content and entries without a topic, then one row per topic with its icon, name, current values and a chevron. The Permissions row stands apart at the bottom. It says how many permissions are denied, or that all are allowed.
- **Topic page.** It shows the topic's title and only that topic's entries.
- **Sidebar.** Inside a topic or the Permissions page, the sidebar shows a way back with the plugin's name, the topics and the Permissions page. It uses the existing settings menu component. A style local to this list makes the hover fill weaker than the selected fill, because neighbouring rows are often hovered while one is selected.
- **Attention.** A topic with an `attention` reason shows a warning icon with that reason as its tooltip, in the sidebar and on the first page. It is a separate control beside the row, so the keyboard reaches it.
- **Keyboard.** When a click or a key press replaces the page, focus moves to the new page's heading.

## Compatibility and migration

Existing packages publish no topics and keep their page. No stored setting changes. The declaration only gains optional fields. A package that uses them requires SDK `^1.2.0`. The [catalog client](../../../../src/main/features/plugins/package/official/OfficialPluginClient.ts) offers such a release only to hosts in that range.

## Acceptance criteria

- AC1 — The declaration accepts valid topics and controls, and rejects duplicate or reserved topic IDs, undeclared topics, a control on the wrong entry type and any of these fields in a third-party manifest. (verification: unit)
- AC2 — The first page of a plugin with topics shows the header with the update check, a pending update, the plugin's own content, one row per topic and the Permissions row, without permission switches. A built-in plugin shows no update check. (verification: renderer)
- AC3 — A topic page shows only its own entries, the sidebar lists the topics with a way back, and back, deep links, reload and unknown topics behave as described. (verification: renderer)
- AC4 — The Permissions page holds host access, skills, MCP servers and package information, without the update check, and its row reports the number of denied permissions, or that all are allowed. (verification: renderer)
- AC5 — Topic values and attention reasons appear on the rows, refresh after a saved setting or a plugin event, and a failed or stale read leaves the names in place. (verification: unit and renderer)
- AC6 — A tooltip description opens on hover, keyboard focus and click, and closes with Escape. (verification: renderer)
- AC7 — The slider and segmented control save and reset a plugin setting, and the settings link opens its Cherry page. (verification: renderer)
- AC8 — A plugin without topics renders the same page, route and sidebar as before. (verification: renderer)
- AC9 — With a signed package in the running app, a topic page survives a reload, and switching the plugin off or updating it returns to a valid page. (verification: Electron)

## Risks

- Topics disappear while the plugin is off, so a person cannot browse its settings then. Keeping the last declaration would solve it at the cost of settings that nobody validates against the installed version.
- Open pull requests move parts of `PluginSettingsDetail`. New pages live in their own files to keep the conflict small.
- The label in a topic value is plugin text. The host truncates it on one line, and a long translation can be cut off.
