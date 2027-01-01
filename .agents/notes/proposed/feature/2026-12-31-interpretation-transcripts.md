# Agent Note: Keep, export and save interpretation transcripts

Status: proposed

English | [中文](2026-12-31-interpretation-transcripts.zh.md)

## Problem

What was said in an interpreted meeting exists only in memory. Starting another session or quitting deletes it, without a warning. After an hour of a meeting, one click on "Start again" is enough to lose all of it. People can only prevent that by copying the text by hand every time.

Keeping it has a price as well. A transcript holds what other people said, so nothing may be stored before the person has decided it, and it must not leave the computer unnoticed.

## Current behavior and evidence

- `InterpretationSessionService` keeps the sentences and gaps of the last session until the next one starts, someone clears them, the plugin is switched off or the application quits. The [session decision](2026-12-30-live-interpretation-session.md), the [caption controls decision](2026-12-31-interpretation-caption-controls.md) and the [plugin decision](2026-12-31-live-interpreter-plugin.md) say so. They stay valid for the text in memory; this note adds what is kept beyond it.
- A full backup contains `Data`, `IndexedDB`, `Local Storage` and `cache.json`. A slim one contains the database and `cache.json`. Both can be uploaded automatically (`LegacyBackupManager`, `AutoBackupService`). The notes are in `Data/Notes`, unless someone chose another folder.
- `~/.cherrystudio` (`cherry.home`) is in neither backup.
- `CaptionSegment` already has an ID and a revision, both texts with their languages, times, and the speaker with how certain the match is. `InterpretationGap` has the missing stretches.
- Closing the caption window ends the session and removes the page, so that page cannot be the one that stores.
- `file.save_text` asks for a place and saves a text there. `exportContentToNotes` writes a text to the notes.
- [Smart minutes](https://github.com/CherryHQ/cherry-studio/pull/31601) need a stored transcript whose sentences they can refer to.

## Bounded context and domain model

- **Kept transcript** — all sentences and gaps of one session with its start, duration, engine and directions, stored on this computer. There is one for each session, and its ID is the ID of the session.
- **Consent** — the answer to the question whether transcripts are kept: not asked yet, yes or no.
- **Export** — a file that someone saves in a place of their choice.
- **Note** — a readable copy in Cherry's notes, made when someone asks for it. It has a life of its own: editing or deleting it does not change the kept transcript.

For example, Lin ends her first meeting. Nothing is stored yet. The closing card asks whether transcripts should be kept on this computer. She agrees, and this meeting is stored at once. After the next meetings nobody asks again. In the plugin she opens the list, exports one meeting as subtitles, saves another to her notes and deletes a third.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| The running session and its text in memory | `InterpretationSessionService` | Knows nothing about files |
| Keeping, listing, reading and deleting | `InterpretationTranscriptService` in the main process | The only one that touches the files. Follows the session through its states and checks the consent itself |
| Consent | A preference | Written by the closing card and by the transcript page |
| What a transcript looks like as SRT, Markdown or plain text | Plain functions in the renderer, beside those that copy it today | The export and the notes use the same ones |
| The list, exporting and saving to notes | The transcript page of the plugin | Uses the existing `file.save_text` and `exportContentToNotes` |
| Minutes | Their own service | Read a kept transcript by its ID and never change it. They lie in its folder, and a file of theirs is only written while that folder exists |

## Invariants

1. Nothing is stored before a person has agreed, and nothing more after they have withdrawn it.
2. Only text is kept, never sound.
3. A kept transcript is not in `Data`, the database, a preference, the page storage or a log. It leaves the computer only when someone saves, exports or copies it, or agrees to have minutes written by a cloud model.
4. Only a person deletes a transcript. Neither its age nor the number of transcripts does.
5. Deleting removes it from the disk with everything that was made from it and lies beside it, from memory and from every window. Notes and exported files stay, and the question before deleting says so.
6. A file is either complete or absent. Until the new one is written, the old one stays.
7. Every sentence keeps its ID, revision, times, both texts and speaker. What refers to a sentence today still finds it tomorrow.
8. A session that is still active can be neither deleted nor listed.
9. Whoever made something from a transcript learns when its text is gone for good.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| The first session ends | Its text is in memory only. The closing card asks whether transcripts are kept | Answer there or on the transcript page |
| The question is answered with yes | The session that has just ended is stored, and so is every later one | Withdraw it on the transcript page |
| It is answered with no | Nothing is stored, and nobody asks again | Agree on the transcript page |
| It is not answered | Nothing is stored. The text stays in memory as before | The next closing card asks again |
| A session ends or fails after the person agreed | Its transcript is kept, unless nothing was said | None needed |
| The application quits during such a session | The transcript is kept with everything said so far | None needed |
| The application crashes during such a session | The transcript is kept, but the last minute may be missing | None for that minute |
| The text is not kept, and someone can start again | The closing card says that starting again deletes the text | Agree, copy or export it |
| A transcript cannot be stored, for example because the disk is full | The card gives the reason. The text stays in memory | Copy or export it, or make room and try again |
| The consent is withdrawn during a session | The file of this session is removed. Transcripts from before stay, and the page offers to delete them | Agree again before the session ends |
| The plugin is switched off | A running session ends and is kept like any other. The text in memory is deleted. Kept transcripts stay, but cannot be seen | Switch it on again, or delete them before |
| A file cannot be read | The others are listed. This one is shown as unreadable and can be deleted | Delete it |
| A transcript is deleted while minutes are written from it | The event names its session. The request stops, and its folder is gone, so nothing can be written there | None needed |
| A backup is restored on another computer | The list is empty there | Export what is needed elsewhere, or save it to the notes |

## Falsifiable assumptions and revisit conditions

- **One question is enough.** It covers all later sessions, and every kept one is in the list. Revisit if people are surprised to find old meetings there.
- **One transcript file for each session is enough.** Two hours are about one megabyte, and the list only reads the first line of each file. Revisit with an index when searching through all transcripts is needed.
- **A minute is an acceptable loss after a crash.** Revisit if sessions crash in practice.
- **Transcripts need no encryption of their own.** Chats and notes have none either, and the files can be read only by the user's account. Revisit together with those.

## Alternatives considered

- **Keep transcripts from the first session on, and allow switching it off.** The first meeting would be safe without an answer. But what other people said would be stored before anybody had decided it.
- **Keep them in the database, as the data guide recommends for what people create.** Every backup contains the whole database, also the automatic ones to WebDAV and S3. The transcripts would be uploaded unnoticed.
- **Use the notes as the only store.** They are in the backup as well, and often in a synchronized folder. A note also has no IDs of sentences, so subtitles and minutes could not be made from it.
- **Save every session to the notes automatically.** It would save one click for each meeting, but make a second copy of all of them. It can follow as a setting.
- **Delete transcripts after some weeks.** People would lose meetings they still need, or have to remember a date.
- **Delete kept transcripts when the plugin is switched off.** A switch that can be turned back would destroy months of meetings. People who want them gone delete them in the list.
- **One file for each session, without a folder.** It is simpler today. But minutes would then need a place of their own, and every deletion would have to find them there. Adding folders later would move people's files.
- **Let the `cleared` event announce deleted text.** It goes only to windows, and it does not come when the next session replaces the text. It also says nothing about kept transcripts.
- **Store from the caption window.** It is gone as soon as someone closes it, and that is how many meetings end.

## Proposal

1. `InterpretationTranscriptService` keeps transcripts in `~/.cherrystudio/live-interpreter/transcripts`. Each session has a folder named by its ID, with the transcript in `transcript.jsonl`. What is made from it later, like minutes, lies beside it. The first line of the transcript has the version of the format, start, duration, engine, directions, and the numbers of sentences and gaps. Each further line is one sentence or one gap.
2. After the person has agreed, it writes the file when a session ends, and at most once a minute while one runs. Without a finished sentence there is no file.
3. While the question is open, the closing card asks it in one sentence, says that the text stays on this computer until someone deletes it, and offers "Keep" and "Don't keep".
4. The transcript page has the same choice as a switch. Its text says that kept transcripts stay when the plugin is switched off. A tooltip says that no backup of Cherry Studio contains them, so they do not move to another computer with one. Below it is the list of kept transcripts with date, duration, languages and number of sentences. Each opens in the view that the last session has today, with buttons to copy, export, save to notes and delete. One button deletes all after a question.
5. Export offers SRT, Markdown and plain text, each with both languages, the translation or the original.
6. "Save to notes" makes a note from the Markdown, named by the start of the session. Beside it stands that notes may be synchronized or part of a backup.

| Key | Default | Meaning |
| --- | --- | --- |
| `feature.interpretation.transcript.keep` | `ask` | `ask`: nothing is stored, and the closing card asks. `on`: every session is kept on this computer. `off`: nothing is stored |

In SRT, each sentence is one subtitle with the name of its speaker if there is one. Its time is the time of the session, which stands still during a pause. A sentence without an end lasts until the next one, at most five seconds.

### Reading kept transcripts

Two calls are the contract for every consumer, in the main process and in windows:

| Main process | Route | Returns |
| --- | --- | --- |
| `InterpretationTranscriptService.list()` | `ai.interpretation.transcript.list` | The heads of all kept transcripts of sessions that have ended, latest first: ID, start, duration, engine, directions, and the numbers of sentences and gaps. Of an unreadable one only the ID |
| `InterpretationTranscriptService.read(id)` | `ai.interpretation.transcript.read` | One head with all `CaptionSegment` and `InterpretationGap` values, unchanged and in the order of the session |

`read` fails with `transcript_not_found` when there is no kept transcript with this ID, and with `transcript_unreadable` when there is one that is damaged or has a newer format. The text of a session that is not kept comes from `InterpretationSessionService.getSnapshot()`, as today.

So a consumer gets, for every sentence, an ID and a session ID that never change, the revision, the times, the original and the translation with their languages, and the speaker with how certain the match is. It refers to a sentence by both IDs and remembers the revision it has read. When a person corrects a sentence one day, its revision increases, and what was made from the old one can be marked.

### Learning that text is gone

`InterpretationTranscriptService.onDeleted` gives the IDs of sessions whose text is gone for good, neither on the disk nor in memory. It fires once for each session, after the text is gone:

| What happens | The session was kept | It was not kept |
| --- | --- | --- |
| Someone deletes it, or all of them | Named | Named |
| The next session starts | Not named, because it can still be read | Named |
| The plugin is switched off | Not named | Named |

So one event covers minutes on the disk and minutes in memory. Requests for a named session stop, and minutes in memory are dropped. Minutes on the disk went with the folder. For this, `InterpretationSessionService` tells the transcript service when it drops a text, also when the next session replaces it. Its `cleared` event stays as it is, for windows.

`InterpretationTranscriptService.directoryOf(id)` gives the folder of a kept transcript. Whoever writes there does not create it.

`ai.interpretation.transcript.delete` and `delete_all` remove transcripts, and `ai.interpretation.transcript.changed` tells every window that the list is different. `delete` also clears the session in memory if it is the same one, and so replaces `ai.interpretation.session.clear_transcript` for windows.

`interpretation.transcript.result` in the shared cache says whether the last session could be stored, and if not, why: the disk is full, access is denied, or something else. `ai.interpretation.transcript.retry` tries again at once, and the service does so once a minute.

Recordings, writing minutes, correcting text, renaming speakers, searching through all transcripts, and choosing the folder or the content of notes stay out of this change.

## Compatibility and migration

Nothing was stored before, so nothing is migrated. A file with a newer version of the format is listed but not opened.

## Acceptance criteria

- AC1 — Before the question is answered, and after it was answered with no, there is no file of any session, also after a crash or quitting. (verification: unit)
- AC2 — The closing card asks until it gets an answer. Yes stores the session that has just ended and every later one without asking again. (verification: unit, renderer)
- AC3 — A kept session that ended, failed or was running when the application quit can be read after a restart with every sentence, revision, time, language, speaker and gap. (verification: unit)
- AC4 — After a crash, everything that was finished more than a minute before it can be read. (verification: unit)
- AC5 — Starting another session, closing the caption window and switching the plugin off leave kept transcripts unchanged. Withdrawing the consent during a session removes only the file of this session. (verification: unit)
- AC6 — Writing that fails in the middle leaves the previous file intact, and the closing card gives the reason. Whenever the text is not kept, the card says that starting again deletes it. (verification: unit, renderer)
- AC7 — Deleting a transcript removes it from the disk, the list, the snapshot and every open window. The running session cannot be deleted. (verification: unit, renderer)
- AC8 — An unreadable file does not hide the others and can be deleted. Reading it gives another error than reading a transcript that does not exist. (verification: unit, renderer)
- AC9 — The list shows the latest transcript first, and each can be opened, copied, exported, saved to the notes and deleted. Deleting asks first and says that notes and exported files stay. The page says that kept transcripts stay when the plugin is switched off, and that backups do not contain them. (verification: renderer)
- AC10 — The SRT export is valid, in the order of time, without an empty subtitle and with no end before its start. All three formats contain both languages or only the chosen one. (verification: unit)
- AC11 — A note is written only when someone asks for it, and two notes with the same name do not overwrite each other. (verification: renderer)
- AC12 — No text of a transcript appears in a log, a preference, the database or a full backup, except through a note. (verification: unit)
- AC13 — In the running application, a meeting can be opened, exported and saved to the notes after quitting and starting again. (verification: Electron)
- AC14 — `onDeleted` names each session exactly once when its text is neither kept nor in memory any more: after deleting one or all, and, if it was not kept, after the next start, clearing and switching the plugin off. A kept session that only leaves the memory is not named. (verification: unit)
- AC15 — Deleting a transcript removes its folder with every file in it, and nothing can be written there afterwards. (verification: unit)

## Risks

Once someone has agreed, meetings stay on the computer until they are deleted, so anyone who uses the account can read old ones. The list shows how many there are and has a button that deletes all. The files are not encrypted, and a backup of the whole home folder by another program contains them. Until the question is answered, the first meeting can still be lost by starting again or quitting; only the card warns about it. A backup of Cherry Studio does not contain the transcripts, so they do not move to another computer with it. The times in an SRT file do not match a recording that someone else made, once the session was paused.
