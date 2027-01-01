# Agent Note: Interpretation caption controls, look and transcript

Status: proposed

English | [中文](2026-12-31-interpretation-caption-controls.zh.md)

## Problem

People can follow a conversation in the caption window, but what was said is lost to them once it leaves the captions. They cannot look back during a meeting or copy the text after it.

They also cannot set the captions up the way they need them. Both languages are one choice from a list of ready-made combinations. Font, colours and text edge are fixed, and after trying a few styles there is no way back. The buttons explain themselves with the tooltips of the operating system, which look different from the rest of Cherry Studio.

## Current behavior and evidence

- The [caption window decision](2026-12-30-interpretation-caption-window.md) owns the window, its tie to the session, the toolbar and the six existing caption preferences. It left settings and the transcript out; this note adds them. Everything it decided stays valid except one assumption, that the strip beside the captions may block clicks: the transcript makes that empty area too large.
- `InterpretationSessionService` keeps the latest revision of every utterance and every gap until the next session starts, and the snapshot carries them. The caption window already holds the whole text. To the [session decision](2026-12-30-live-interpretation-session.md), this note adds two more ways in which the text goes: someone clears it, or the plugin is switched off.
- An engine lists the directions it supports. The toolbar turns that list into combinations, so an engine with ten languages would offer more than a hundred entries.
- The window is only as large as the captions and the strip beside them. Everything drawn beyond that is cut off, so menus make the window grow before they open. Tooltips use the `title` attribute instead.
- On macOS and Windows, Electron can hand clicks to the application behind a window and still report the pointer to it (`setIgnoreMouseEvents` with `forward`). Linux has no such report.
- `system.get_fonts` lists the installed fonts. Windows lists many Chinese fonts under their Chinese names.
- The [plugin proposal](https://github.com/CherryHQ/cherry-studio/pull/31447) gives the captions a settings page and lets people choose their width and place there. It builds on this change.
- Any window can open a page of the main window with `navigation.open_route_in_main`.

## Bounded context and domain model

- **Pair** — the two chosen languages and whether both are interpreted. A one-way pair has a source and a target. In a two-way pair, the order has no meaning.
- **Look** — everything people choose about the appearance of the captions. Their width and place are not part of it.
- **Own colour** — a colour that replaces the preset's. Without one, the preset decides.
- **Edge** — an outline or a shadow around the letters.
- **Transcript** — the finished utterances and the gaps of the current session, in the order of their time.

For example, someone chooses yellow for the translation and white for the background. Yellow is too similar to white, so the translation gets an outline, and the darker original does not. Choosing a preset brings its colours back.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Text of the session | `InterpretationSessionService` | Only in memory, until someone clears it, the plugin is switched off, the next session starts or the application quits |
| Showing and copying the transcript | The caption window's renderer | Reads the session it already follows; no new route |
| Clearing the text | `InterpretationSessionService`, with one new route | Only the session that ended last. The transcript page of the plugin has the button |
| Choosing a pair | The toolbar | Sends directions the engine lists, with the existing `set_directions` |
| The look | Preference | Written by the caption window and by the captions page of the plugin |
| Turning the look into colours and sizes, and its defaults | One module shared by the window and the captions page | A preview or a reset cannot differ between them |

## Invariants

- The transcript is never written to disk, logged or sent anywhere. Copying puts it on the clipboard because someone asked for it. The [transcripts proposal](2026-12-31-interpretation-transcripts.md) replaces the part about the disk: once someone has agreed, a service of its own keeps each session on this computer. The caption window still writes nothing.
- Clearing never touches a session that is still active or one that started later. Afterwards no window shows the text, and nothing that arrives late brings any of it back.
- The language menu offers only what the current engine supports, and never changes the engine.
- Whatever colours people choose, the text stands out from what is behind it: without an edge of its own, it gets an outline when the background is faint or too similar to the text.
- Room for tooltips and panels is made on the side away from the captions, and the captions do not move when it is made.
- Where the window shows nothing, clicks reach the application behind it. The captions, an open menu and a drag keep their clicks. On Linux nothing passes, and the window is only as wide as the open transcript.
- A font is reported as not installed only when the list of installed fonts was read and has none of its names. The usual font is always available.
- The reset in the style panel brings back the usual look, width and place. It keeps the languages and which text is shown, because those are chosen in other menus.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| The transcript is open when the session ends | It stays open, beside the closing card | None needed |
| Another session starts | The transcript begins empty | None needed |
| New sentences arrive while someone reads further up | The list does not move | Scroll to the end to follow again |
| The window loses focus | The transcript stays open; menus close | None needed |
| The caption window is closed | The session ends. Its text stays in memory, where the transcript page of the plugin can show, copy and clear it | Clear it, start another session or quit to delete it |
| Someone clears the text | It disappears from every window, with its gaps. How the session ended and how long it took stay | None; it cannot be brought back |
| Clearing is requested before the session has ended | Refused, and nothing changes. The button is offered only afterwards | End the session first |
| The plugin is switched off | The session ends and its text is deleted | None; it cannot be brought back |
| Copying fails | The button says so; the text can still be selected | Copy again |
| A language is chosen that the other one cannot be combined with | The other side changes to a language the engine supports with it | Choose another one |
| The display has too little room beside the captions | The panel becomes smaller and scrolls; a tooltip may appear over the captions | Move the captions |
| A stored colour, font or edge is invalid | The preset's colour, the usual font or no edge is used | Reset the look |
| The chosen font is not installed on this computer | A similar font of the system is used; the choice is kept | Choose another one, or install it |
| The installed fonts cannot be listed | All four can be chosen | Open the page again |

## Falsifiable assumptions and revisit conditions

- **Two short lists are enough to choose languages.** Revisit with search and groups when an engine offers more languages than fit into the menu.
- **Four font families cover the need.** Revisit if people ask for a particular installed font.
- **A long session can be drawn as one list.** An hour is about a thousand short entries. Revisit with virtual scrolling if opening the transcript of a long session is noticeably slow.

## Alternatives considered

- **A separate window for the transcript.** It could be larger, but would cover more of the meeting, and people would have to arrange two windows.
- **Open the transcript as a menu.** Menus close when the window loses focus, and people take notes in another application while they read.
- **Delete the text when the caption window closes.** Nobody else could read it afterwards. But people end a meeting by closing the window and then want to copy the text, and an accidental close would delete all of it. Whoever wants it gone can clear it.
- **Clear the text during a session.** It would empty the captions people are reading, and the sentence being spoken would come back with its next word.
- **Show unfinished sentences in the transcript.** They are already on the screen below it, and a list that rewrites its last entry is hard to read.
- **Keep one list of combinations.** Every language added to an engine adds several entries for each language already there.
- **All style settings in the small panel.** Nothing would need a page, but settings people choose once would hide the few they change during a meeting.
- **Choose from all installed fonts.** Most of them cannot show Chinese, and the list differs on every computer.
- **Reserve room for tooltips all the time.** The window would never change size, but on Linux an invisible area would block clicks permanently.

## Proposal

1. Use Cherry's `Tooltip` in the toolbar. The window makes room for it when the pointer or the keyboard reaches the toolbar.
2. Replace the list of combinations with two language fields, a button that swaps them, and a switch for both directions. A two-way pair has nothing to swap.
3. Add a transcript panel beside the captions, opened from the toolbar and from the closing card, with a button that copies everything as plain text. Add a call that clears the text of the session that ended last, for the transcript page of the plugin and for switching the plugin off.
4. Add preferences for font, three colours and edge. The six existing ones keep their names and values. The captions follow each change at once. The captions page marks fonts that are not installed and does not offer them. A preset clears the own colours.
5. Give the style panel buttons for smaller and larger text, a reset, and a way to the captions page of the plugin. That way, and the reset of width and place, follow once the plugin brings the page, so that no button leads nowhere.
6. Let clicks through wherever the window shows nothing. On Linux, make the window as narrow as the transcript while that is open.

| Key | Default | Meaning |
| --- | --- | --- |
| `feature.interpretation.caption.font` | `sans` | `sans`, `serif`, `rounded` or `kai` |
| `feature.interpretation.caption.translation_color` | empty | `#rrggbb`, or empty for the colour of the preset |
| `feature.interpretation.caption.original_color` | empty | The same for the original |
| `feature.interpretation.caption.background_color` | empty | The same for the background |
| `feature.interpretation.caption.edge` | `none` | `none`, `outline` or `shadow` |

These five are chosen on the captions page of the plugin, where each changed setting can also be reset on its own.

Saving, exporting, searching and marking transcripts, renaming speakers, the user's own presets, choosing a display, locking the captions and letting clicks through them stay out of this change. Width and place belong to the plugin proposal.

## Compatibility and migration

New preferences have defaults that give the look of today, so nothing is migrated.

## Acceptance criteria

- AC1 — Every toolbar button explains itself with Cherry's tooltip on hover and on keyboard focus, and the window has room for it beside the toolbar. (verification: renderer)
- AC2 — The two languages are chosen separately; the swap button reverses a one-way pair; choosing the other side's language swaps the two; both directions are offered only when the engine supports both. (verification: renderer)
- AC3 — A choice never requests directions the engine does not list: the other side changes to a supported language instead. (verification: renderer)
- AC4 — The transcript shows every finished utterance with its time, its speaker when known, the original and the translation, and every gap of one second or longer at its time, during the session and after it. (verification: renderer)
- AC5 — The transcript follows new entries at its end, stays where it is while someone reads further up, and stays open when the window loses focus. (verification: renderer)
- AC6 — Copying puts the whole transcript on the clipboard as plain text and says whether it worked. (verification: renderer)
- AC7 — Font, colours, edge and lines apply to open captions at once, and a stored value that is not valid falls back to a readable one. (verification: renderer)
- AC8 — Text without an edge gets an outline when the background is faint or too similar to the text, for the original and the translation separately. (verification: unit)
- AC9 — The style panel resets the look, the width and the place of the captions at once; the shown text and the languages stay. (verification: renderer)
- AC10 — The style panel changes the text size in steps and opens the captions page of the plugin in the main window while the session continues. (verification: renderer)
- AC11 — In the running application, tooltips and the transcript do not move the captions, and changes on the captions page show in them. (verification: Electron)
- AC12 — On macOS and Windows, clicks beside the toolbar and the transcript reach the application behind, and clicks on anything visible stay in the window. On Linux the window is as wide as the open transcript. (verification: renderer, Electron)
- AC13 — A font counts as installed under any name a system lists it by, and none is marked when the list cannot be read. (verification: renderer)
- AC14 — Closing the caption window ends the session and keeps its text: the snapshot still has it, and the next session starts without it. (verification: unit)
- AC15 — Clearing empties the transcript in the snapshot and in every open window, and keeps how the session ended. It is refused until the session has ended, and for any session but the last one. (verification: unit, renderer)
- AC16 — Switching the plugin off ends the session and deletes its text and gaps, also when the session had ended before. (verification: unit)

## Risks

Making room for a tooltip resizes a transparent window more often than opening a menu does; if a system shows a stretched frame, the room has to stay for as long as the toolbar shows. People can choose colours that are readable but tiring. An outline that appears by itself may surprise someone who chose none. Until the captions page of the plugin offers them, font, colours and edge cannot be chosen anywhere. Windows stops reporting the pointer while a window with administrator rights is in front, so until another window is, clicks may still pass through a part of the caption window that has become visible. The transcript is lost when the next session starts, so people who expect it to be kept have to copy it first. Until then, anyone who uses the computer can read what was said, also after the caption window has been closed, unless someone clears it or quits the application. Clearing cannot be undone.
