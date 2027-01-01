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
| Chosen engine | The engine a person picked. Without a choice it is one that runs on this computer: a ready one first, then one that still lacks its models, and a demonstration last. |
| Language pair | Two languages and whether both are interpreted. It becomes one or two directions when a session starts. |
| Demonstration engine | A scripted engine of a development build. It says so in its own information. |

## Ownership and boundaries

| Owner | Decides |
| --- | --- |
| Preference `feature.interpretation.enabled` | Whether the plugin is on. The plugin list, both services, the shortcuts, the tray menu and the icon in Launchpad follow this one value. |
| `InterpretationSessionService` | Whether a session may start, and the end of a session and of its text when the plugin is switched off |
| `InterpretationCaptionWindowService` | The window, including closing it when the plugin is switched off |
| Preferences | Chosen engine, language pair, caption look and caption width |
| Persistent cache in the main process | The place of the captions on the screen |
| Panels in the renderer | Layout and editing. They keep no state that another window needs. |

The settings pages stay a consumer. The session does not know them, and every way to start a session passes the same check.

## Invariants

1. While the plugin is off there is no session, no caption window, no shortcut, no entry in the tray menu and no icon in Launchpad, whichever window or shortcut asks.
2. Switching the plugin off ends a running session, closes its window and deletes the text of the last session. Switching it on starts nothing.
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
| Plugin is switched off during a session | The session ends at once and its text is deleted. The window closes instead of showing the end of the session. |
| A shortcut, the tray menu or the icon cannot start a session | The plugin's page opens and shows the reason. |
| Chosen engine is missing or not ready | The choice stays. The first page and the topic name the engine and the reason, and Start is not available. |
| No engine at all | The first page says that no engine is installed. |
| A model is missing | The first page and the topic say so and offer the installation. Start becomes available by itself afterwards. |
| The local models cannot run on this computer | The first page and the topic say whether the operating system, its version or the processor is the reason. No model is offered, because none would help. |
| A chosen model does not suit interpretation | The first page and the topic name the model and the reason, and the other models stay available. |
| A session breaks off | The first page shows the reason next to Start until the next session begins. |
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
- **Keep the switch in the plugin table.** The row would need a new default, and the shortcuts would need their own way to learn about the switch. A preference already reaches all of them.
- **Offer to keep a session running on a locked screen.** A locked screen always releases the microphone, so the choice could not keep its promise.
- **Hide the plugin in released builds until an engine exists.** People could not see that it is coming, and the state "no engine" needs an honest page anyway, for example after a model was deleted.

## Proposal

### Plugin and switch

`cherry.live-interpreter` joins the built-in catalog without skills or MCP servers. Its switch is the preference `feature.interpretation.enabled`, the same mechanism that browser use and computer use have. It is off by default. While it is off, the plugin's page says so and offers to turn it on. The page shows no version, as the list of plugins does for every built-in plugin, because these update together with Cherry.

`InterpretationSessionService.start` refuses with the new reason `plugin_disabled`. It checks again after each wait before the session begins. Both services follow the preference: the session service ends the session and the window service closes the window.

### The icon in Launchpad

Launchpad lists pages of plugins. An entry of a plugin that ships with Cherry may run an action instead. A package declares its entries as data, and that data has no field for an action.

The icon of the interpreter starts a session with the saved engine and languages, and it can be pinned to the sidebar. While a session is active, a click brings the captions to the front. It neither ends nor resumes the session, so nobody ends a meeting by accident. In Launchpad, the icon then carries the same light as an open mini app.

A page that starts a session when it opens was rejected, because restoring the tabs after a restart would open the microphone.

### Panels for built-in plugins

The settings contribution of a built-in module gains three optional parts:

| Field | Meaning |
| --- | --- |
| `topics[].component` | Fills the topic's page below its title. Rows declared in `schema` for the same topic follow it. |
| `topicValues` | A component that computes the values of the topic rows in the renderer and passes them to its child. Without it the host reads them from the package as before. |
| `permissionsPage` | `false` leaves out the Permissions page and its row. |

The loader for packages builds a contribution field by field from validated data, so none of the parts can come from a package. Live interpretation has no Permissions page. It needs the microphone, the computer's sound, or both. The system decides about each of them, and the sound topic shows what it allows.

### Pages

- **First page.** A panel with moving captions in the current look, then the language pair and the engine beside each other, the notice of where the sound goes, and Start. During a session the button stops it. Beside it are the keys that do the same from any application, or a button that leads to where they are set. The topic rows follow with their current values.
- **Languages and engine.** Two language cards with a swap button between them and the choice of one or both directions. Engine cards compare where the sound is processed, whether a connection is needed and which languages are possible. A demonstration engine is named as a demo. Below them are the models that the engine can use on this computer, for recognition and for translation. One button installs whatever is missing. It names the size, and it downloads nothing while the disk has too little room. Each model names its languages and its size, before and after the installation. The size has a tooltip with the version. Models have no release numbers, so this is the start of the pinned revision in the model's own repository. Each model shows its progress, and the installation goes on when the page is closed. A link leads to Cherry's page for local models, the only place that deletes them.
- **Captions.** A small screen on which the captions can be dragged to nine places and widened with the pointer or the arrow keys, preset thumbnails, then content, size, lines, the two opacities, font, edge and colours. A changed value can return to its default. An open caption window follows at once, and the page follows a drag of the window.
- **Transcript.** The text of the last session with its speakers and pauses, a button to copy it, and one to clear it once the session has ended. Clearing cannot be undone, so the page asks first. The text stays in memory only, until someone clears it, the next session starts, the plugin is switched off or the application quits. The [transcripts proposal](2026-12-31-interpretation-transcripts.md) adds a list of earlier sessions for people who agreed to keep them; switching the plugin off does not delete those.
- **General.** The shortcuts for starting and stopping and for pausing. Both work in every application and are unset at first. A shortcut that works everywhere takes its keys from every other application, and no combination is free on all three systems and keyboard layouts. Ctrl+Alt, for example, types characters on many European keyboards. A locked screen and sleep always pause, so neither is a choice.
- **Sound.** What a session listens to: the microphone, the computer's sound, or both. The choice applies from the next session, and its explanation recommends a headset for both. Adding the computer's sound checks its permission once, because macOS only tells after an attempt. What this computer cannot do is greyed out, with the reason. Below are the microphone, automatic gain and how easily a sound counts as speech, next to a picture of the last seconds that tells speech from other sounds. A test shows the same without a session, and a changed sensitivity applies to it at once. Without the microphone as a source, only the gain and the picture stay. When the system refuses a chosen source, the topic says so and opens the system's settings. Windows asks for no permission, so a failed attempt there says that the sound could not be opened and offers to try again. The [Spec for system sound](https://github.com/CherryHQ/cherry-studio/pull/31599) describes how a session hears the computer.

Explanations sit behind an info icon beside the name. Only the current state, errors and the notice of who receives sound or text stay visible.

### Preferences

| Key | Default | Meaning |
| --- | --- | --- |
| `feature.interpretation.enabled` | `false` | The switch of the plugin |
| `feature.interpretation.engine` | `null` | ID of the chosen engine |
| `feature.interpretation.languages` | Chinese and English, both ways | The language pair |
| `feature.interpretation.caption.width` | `null` | Width in percent of the display. Without one, the captions are as wide as is easy to read |
| `shortcut.interpretation.toggle`, `shortcut.interpretation.pause` | unset | The two shortcuts |

The place of the captions belongs to the displays of one computer. It is in the persistent cache as `interpretation.caption_box`, not in a preference.

An engine that is a demonstration reports `demo: true`.

## Compatibility and migration

No table or column changes, and other built-in plugins keep their state. The interpretation contract gains one error reason and one optional field. An older version ignores the new preferences.

## Acceptance criteria

- AC1 — On a new and on an existing database the plugin is listed as off, other built-in plugins keep their state, and a choice survives a restart. (verification: unit and Electron)
- AC2 — While the plugin is off, starting a session is refused. Switching it off during admission, start, a session or a pause ends the session and closes the window. Switching it off also deletes the text of the last session. (verification: unit)
- AC3 — A built-in module can fill a topic page and supply topic values, and a package that declares either is refused or ignored. (verification: unit and renderer)
- AC4 — The first page shows the current look, languages and engine, starts a session with them, stops it, and explains each reason why it cannot start. (verification: renderer)
- AC5 — A development build labels the scripted engine as a demonstration. Without an engine the page says that none is installed and offers no Start. (verification: unit and renderer)
- AC6 — Changing the languages during a session switches its direction and keeps the old pair when the engine refuses. (verification: renderer)
- AC7 — Each topic changes and restores its values by pointer and by keyboard, and its row shows the current value. (verification: renderer)
- AC8 — No explanation is visible outside an info icon, and every info icon opens by hover, focus and click. (verification: renderer)
- AC9 — In the running application, Start opens the caption window, width and place agree between the page and the window, and switching the plugin off closes the window. (verification: Electron)
- AC10 — The shortcuts start, stop and pause a session, and do nothing while the plugin is off. (verification: unit)
- AC11 — One button installs only the missing models, shows the progress of each, and downloads nothing when the disk is too full. Start becomes available without opening the page again. (verification: renderer and Electron)
- AC12 — The sound topic changes the source, the microphone, the gain and the sensitivity, shows the level of each source in a session and of a test, leads to the system's settings when a permission is missing, and names what this computer cannot do. (verification: renderer)
- AC13 — The transcript page copies the text, and clears it only after a confirmation and only once the session has ended. (verification: renderer)
- AC14 — The tray menu starts, pauses, resumes and stops a session, offers only what is possible at that moment, and has no such entry while the plugin is off. (verification: unit)
- AC15 — When the local models cannot run, the first page and the topic name the reason. They offer another model only where one can be used. (verification: renderer)
- AC16 — Each local model shows its size, and its version in a tooltip, installed or not. (verification: renderer)
- AC17 — The icon in Launchpad and its pin in the sidebar start a session or show the captions of the active one, and never end or resume it. A double click starts one session. The icon is gone while the plugin is off. (verification: unit and renderer)

## Risks

- Panels are not available to packages, so a second plugin that needs one has to wait for a host control.
- A released build shows a feature that cannot start until its models are installed. The page has to say so without looking broken.
- The interpretation stack is still in review. This work moves the caption components into a shared directory, which conflicts with later edits to those files.
