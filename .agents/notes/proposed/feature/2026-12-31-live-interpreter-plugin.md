# Agent Note: Live interpretation as a built-in plugin

Status: proposed

English | [中文](2026-12-31-live-interpreter-plugin.zh.md)

## Problem

The session service and the caption window of live interpretation exist, but nothing in Cherry Studio offers them. A person cannot find the feature, turn it on, choose languages or start it. Its settings are also hard to use as a column of equal rows, because most of them change something visible: where the captions sit, how they look, which languages are heard.

## Current behavior and evidence

- `InterpretationSessionService` ([#31285](https://github.com/CherryHQ/cherry-studio/pull/31285)) runs one session at a time. Any window can start it with an engine and one or two directions.
- `InterpretationCaptionWindowService` ([#31310](https://github.com/CherryHQ/cherry-studio/pull/31310)) opens the caption window whenever a session starts. The look of the captions is a set of Cherry preferences.
- The only engines are scripted ones, registered in development builds. A released build lists no engine.
- [Built-in plugins](../../../../src/main/services/plugins/builtinPluginCatalog.ts) are always on when they are first seen, unless a preference says otherwise.
- [Settings topics](2026-12-30-plugin-settings-topics.md) give an official package one page per topic. Each page is a list of rows, because a package can only send data.
- [`defineUiPlugin`](../../../../src/renderer/utils/pluginUi.ts) accepts React components, but only from code that ships with Cherry Studio. No built-in plugin uses it yet.

## Bounded context and domain model

| Concept | Meaning |
| --- | --- |
| Interpreter plugin | The built-in plugin `cherry.live-interpreter`. Its switch decides whether live interpretation exists for the person. |
| Panel | A React component that ships with Cherry Studio and fills a topic page. It groups the controls around what they change. |
| Chosen engine | The engine a person picked. Without a choice it is the first ready engine that runs on this computer. |
| Language pair | Two languages and whether both are interpreted. It becomes one or two directions when a session starts. |
| Demonstration engine | A scripted engine of a development build. It says so in its own information. |

## Ownership and boundaries

| Owner | Decides |
| --- | --- |
| Plugin state in the main process | Whether the plugin is on. The database row of the built-in plugin is the only record. |
| `InterpretationSessionService` | Whether a session may start, and the end of a session when the plugin is switched off |
| `InterpretationCaptionWindowService` | The window, including closing it when the plugin is switched off |
| Preferences | Chosen engine, language pair, caption look and the choice to pause on a locked screen |
| Panels in the renderer | Layout and editing. They keep no state that another window needs. |

The settings pages stay a consumer. The session does not know them, and every way to start a session passes the same check.

## Invariants

1. While the plugin is off there is no session, no caption window and no shortcut, whichever window or shortcut asks.
2. Switching the plugin off ends a running session and closes its window. Switching it on starts nothing.
3. The plugin is off until a person switches it on. That choice survives an update and a restart.
4. Only code that ships with Cherry Studio can put a component on a settings page. A package, signed or not, still sends data.
5. Cherry Studio never moves from a local to a cloud engine by itself. A cloud engine always follows a person's choice, and the page names who receives the sound.
6. A demonstration engine is labelled wherever it can be chosen or started, and exists only in development builds.
7. A page shows no control that does nothing.

## Lifecycle, failure, and recovery

| Event | Result |
| --- | --- |
| Start while the plugin is off | The main process refuses with its own reason. |
| Plugin is switched off while an engine starts | The engine's signal aborts, no caption appears and the window closes. |
| Plugin is switched off during a session | The session ends at once with the captions it has. The window closes instead of showing the end of the session. |
| Chosen engine is missing or not ready | The choice stays. The first page and the topic name the engine and the reason, and Start is not available. |
| No engine at all | The first page says that no engine is installed. |
| Engine cannot interpret the language pair | The languages show it, and Start is not available. |
| Languages change during a session | The session switches direction. If the engine refuses, the pair stays as it was. |

## Falsifiable assumptions and revisit conditions

- One switch is enough for the window, the session and the shortcut. Revisit if a second feature needs the same session.
- Panels can stay React components in the host. Revisit when a second plugin needs the same panel, because it should then become a host control that packages can name.
- The feature stays part of Cherry Studio. Revisit if it moves to a package of its own. The preferences would remain valid.

## Alternatives considered

- **A page in Cherry's settings.** The feature would be present for everyone, without one switch for its window, session and shortcut.
- **A signed package.** Its settings could only be the host's rows and controls. The draggable preview, the language cards and the engine cards would each need a public contract before one plugin has proved them.
- **An application in Launchpad with a page of its own.** The caption window already is the product. A page would add a step before every start.
- **Check the switch in the settings page only.** A shortcut, a tray entry or another window could then start a session while the plugin is off.
- **Stop the session from the plugin's own `setup` and dispose.** The host also disposes a plugin when it restarts it. The switch itself is the more precise signal.
- **Hide the plugin in released builds until an engine exists.** People could not see that it is coming, and the state "no engine" needs an honest page anyway, for example after a model was deleted.

## Proposal

### Plugin and switch

`cherry.live-interpreter` joins the built-in catalog without skills or MCP servers. A catalog entry can declare `defaultEnabled: false`. It applies when the plugin's row is created, and the row decides from then on.

`InterpretationSessionService.start` refuses with the new reason `plugin_disabled`. It checks again after each wait before the session begins. Both services follow the plugin's state: the session service ends the session and the window service closes the window.

### Panels for built-in plugins

The settings contribution of a built-in module gains two optional parts:

| Field | Meaning |
| --- | --- |
| `topics[].component` | Fills the topic's page below its title. Rows declared in `schema` for the same topic follow it. |
| `topicValues` | A component that computes the values of the topic rows in the renderer and passes them to its child. Without it the host reads them from the package as before. |

The loader for packages builds a contribution field by field from validated data, so neither part can come from a package. The Permissions row appears for a built-in plugin only when it has something to show there.

### Pages

- **First page.** A panel with moving captions in the current look, then the language pair and the engine beside each other, the notice of where the sound goes, and Start. During a session the button stops it. The topic rows follow with their current values.
- **Recognition and translation.** Two language cards with a swap button between them and the choice of one or both directions. Engine cards compare where the sound is processed, whether a connection is needed and which languages are possible. The list of models arrives with the local engine.
- **Captions.** A small screen on which the captions can be dragged and widened with the pointer or the arrow keys, preset thumbnails, then content, size, lines and the two opacities. A changed value can return to its default.
- **Transcript.** The text of the last session, with copying. It stays in memory as today and ends with the application.
- **General.** Pausing when the screen locks, and the shortcut for starting and stopping. Sleep always pauses, so it is not a choice.
- **Sound.** It appears together with the microphone from [#31394](https://github.com/CherryHQ/cherry-studio/issues/31394).

Explanations sit behind an info icon beside the name. Only the current state, errors and the notice of who receives sound or text stay visible.

### Preferences

| Key | Default | Meaning |
| --- | --- | --- |
| `feature.interpretation.engine` | `null` | ID of the chosen engine |
| `feature.interpretation.languages` | Chinese and English, both ways | The language pair |
| `feature.interpretation.pause_on_lock` | `true` | Pause when the screen locks |

An engine that is a demonstration reports `demo: true`.

## Compatibility and migration

A new row is added to the plugin table at the next start. No table, column or existing row changes. The interpretation contract gains one error reason and one optional field. Other built-in plugins keep their default. An older version ignores the unknown row and the new preferences.

## Acceptance criteria

- AC1 — On a new and on an existing database the plugin is listed as off, other built-in plugins keep their state, and a choice survives a restart. (verification: unit)
- AC2 — While the plugin is off, starting a session is refused. Switching it off during admission, start, a session or a pause ends the session and closes the window. (verification: unit)
- AC3 — A built-in module can fill a topic page and supply topic values, and a package that declares either is refused or ignored. (verification: unit and renderer)
- AC4 — The first page shows the current look, languages and engine, starts a session with them, stops it, and explains each reason why it cannot start. (verification: renderer)
- AC5 — A development build labels the scripted engine as a demonstration. Without an engine the page says that none is installed and offers no Start. (verification: unit and renderer)
- AC6 — Changing the languages during a session switches its direction and keeps the old pair when the engine refuses. (verification: renderer)
- AC7 — Each topic changes and restores its values by pointer and by keyboard, and its row shows the current value. (verification: renderer)
- AC8 — No explanation is visible outside an info icon, and every info icon opens by hover, focus and click. (verification: renderer)
- AC9 — In the running application, Start opens the caption window and switching the plugin off closes it. (verification: Electron)

## Risks

- Panels are not available to packages, so a second plugin that needs one has to wait for a host control.
- A released build shows a feature that cannot start until an engine is ready. The page has to say so without looking broken.
- The interpretation stack is still in review. This work moves the caption look into a shared directory, which conflicts with later edits to those files.
