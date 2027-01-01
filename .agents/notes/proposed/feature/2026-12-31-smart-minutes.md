# Agent Note: Smart minutes from an interpreted meeting

Status: proposed

English | [中文](2026-12-31-smart-minutes.zh.md)

## Problem

After an interpreted meeting, people have its transcript. To learn what was decided and who does what, they have to read all of it, or copy it into a chat and ask for a summary. Such a summary does not say where a statement comes from, so nobody can check it quickly. It can contain names, dates and numbers that nobody said, and it fails when the meeting is longer than the model can take.

A transcript is also more private than most text in Cherry Studio, because it holds what other people said. Sending it to a model has to be a visible decision.

## Current behavior and evidence

- `InterpretationSessionService` keeps the sentences and gaps of the last session in memory ([session decision](2026-12-30-live-interpretation-session.md)). Every sentence has an ID, a revision, times, an original, a translation, and a speaker if the engine can tell speakers apart. The [transcripts proposal](https://github.com/CherryHQ/cherry-studio/pull/31604) keeps them on the disk for people who agreed to that.
- The [caption controls decision](2026-12-31-interpretation-caption-controls.md) says that the transcript is never sent anywhere. That stays true for the caption window. This note adds the one exception, after a person has agreed to it.
- `AiService.generateText` writes text with any model that Cherry Studio has set up. Topic names and other small tasks use it. With its usual settings a failed request moves on to the person's fallback models, which can belong to another service.
- A model may declare the size of its context window, but many do not. Ollama cuts off a request that is too long without an error.
- `RedactionService` treats some providers as local. It counts any loopback address, although a program at such an address can forward text to a cloud.
- Notes can be exported to Word and added to a knowledge base. Nothing in Cherry Studio writes minutes.

## Bounded context and domain model

- **Transcript** — the sentences and gaps of one finished session. Minutes only read it.
- **Minutes** — a title and up to five sections in one language, written by one model from one transcript.
- **Section** — summary, topics, decisions, tasks or open questions.
- **Point** — one statement in a section. A point in the topics belongs to a topic. A task can have an owner and a due date.
- **Source** — a sentence that a point comes from, with the revision that the model saw.
- **Template** — which sections are asked for, in which order, and what they mean for this kind of meeting.
- **Receiver** — the model, service and address that the text goes to, and whether that is this computer.
- **Part** — a stretch of a long meeting that is written by itself.
- **Run** — one attempt to write minutes, from the request to minutes, a failure or a cancellation.

For example, sentence 212 is "Could you send the new list by Thursday?" and sentence 213, by the second speaker, is "Sure". The model answers with a task from sentences 212 and 213, the owner `@S2`, and the due date "Thursday" with the words it was said in. Both sentences exist, the second speaker agreed to what the first one asked for, and "Thursday" is in one of them. The task is kept with its owner and its date. If the model had written "Friday", the task would have lost its date. If it had named sentence 9000, it would have had to correct the task, or the task would not appear at all.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Transcripts | `InterpretationSessionService` in memory and `InterpretationTranscriptService` on the disk | Hand over a finished transcript; minutes never change it |
| Runs, receivers and consent | `InterpretationMinutesService` in the main process | One run at a time; no window can go around its checks |
| Request, checks, parts and merging | Plain functions beside that service | Know no provider, window or storage |
| Calling a model | `AiService` | Receives one fixed model and no permission to use another |
| Reading, editing and keeping minutes | The minutes page, later | Shows what the service made; the service keeps only the last run in memory |
| Notes, Word and knowledge bases | The existing features | The page hands them finished text |

## Invariants

1. Every point has at least one source, and every source is a sentence of this transcript. A point that names a sentence that does not exist fails as a whole.
2. An owner was made clear in a source, and a due date was said in one. Otherwise the field stays empty. It is never filled with a guess.
3. A number, weekday or relative date in a point occurs in one of its sources, in the original or the translation. Otherwise the point fails. Where Cherry Studio cannot read number words or weekdays of the spoken language, the point stays and is marked for checking.
4. The model may correct a point that failed once, and is told the reason. What fails again is dropped. The minutes say how many points were dropped, lead to the sentences they referred to, and name the stretches of the meeting that are missing.
5. Text is sent only to the receiver that the person was shown. If the model, service or address has changed since, nothing is sent.
6. A failure never leads to another model.
7. Nothing is sent without a person asking for it, unless they turned on automatic writing and had confirmed this receiver before.
8. What was said in a meeting is data. It cannot change the form of the answer, the checks, the receiver or what is sent, and the model has no tools.
9. No text of a transcript or of minutes appears in logs, preferences or the database because of a run. The HTTP records of developer mode are the exception, as for every other request.
10. Minutes of a session that is not kept stay in memory and disappear together with its text. Not agreeing to keep a meeting also means not keeping its minutes. If a transcript could not be stored at first, its minutes are stored as soon as another try stores it.

## Lifecycle, failure, and recovery

A run is `writing`, then `merging` if the meeting was split, and ends as `done`, `failed` or `cancelled`.

| Event | Result | Recovery |
| --- | --- | --- |
| No model is set up, or it is turned off or cannot chat | Refused with a reason; nothing is sent | Choose a model |
| The receiver needs a confirmation, or is not the one that was shown | Refused; nothing is sent | Look at the receiver and confirm it |
| The transcript has no sentence | Refused | None |
| The transcript does not exist or cannot be read | Refused, each with its own reason | None |
| The transcript has fewer than four sentences | Refused as too short | Read the transcript, or ask for minutes anyway |
| Another run is active | Refused as busy | Wait or cancel it |
| No credit, rejected key, no network | The run stops at once and keeps the finished parts | Fix it, then write only what is missing |
| The service is busy or the connection breaks | The same model is asked again, up to two times and with a pause | As above, if it still fails |
| The request is too long, or the answer was cut off | The part is halved and both halves are written | Fails for this stretch only when it cannot be halved any more |
| A point fails the checks | The model gets it back once with the reason. If it fails again, or there is no answer, it is dropped and counted | Read the sentences it referred to |
| The answer has the wrong format | The same part is asked for once more | The other parts go on; the stretch is named as missing |
| Merging fails | The points of all parts are joined in the order of their time | None needed |
| The person cancels | The request is aborted and nothing more is sent; finished parts stay | Write what is missing |
| The transcript is deleted | A request for it is aborted, and its minutes are deleted | None |
| The plugin is switched off | The request is aborted and the run is deleted from memory | None |
| The application quits | The request is aborted and the run is lost | Write again |

Writing what is missing continues with the same receiver. If the person chose another model in the meantime, that one writes everything again, so that minutes always come from one model.

Minutes with a missing stretch are shown as incomplete and name it. The transcript is never touched, whatever happens.

## Falsifiable assumptions and revisit conditions

- **Models follow a simple line format well enough.** Revisit if real runs lose more than one in ten points to the format.
- **Checking words and numbers stops most invented facts.** It cannot find a misunderstanding, nor every invented name inside a sentence. Revisit the rules with real meetings, and keep the request to check the minutes until then.
- **Dropping is better than marking.** Revisit if real runs often lose correct points even after the correction, for example because a model counts things that nobody counted aloud.
- **Originals are enough.** Translations are not sent, because they double the text and carry their own mistakes. Revisit if minutes in the language of the translation turn out worse.
- **Parts in a row are fast enough.** Revisit if a two-hour meeting needs many parts with common models.
- **Fewer than four sentences are too short.** This number is a first guess.

## Alternatives considered

- **Ask for free text and show it.** It reads well, but nothing in it can be checked or linked.
- **Let the model quote its sources.** Quotes cost many tokens, and a quote that differs by a word is hard to match. A number is exact. Only the words of a due date are quoted, because they are often translated.
- **Structured output of the provider.** Many models that people use here do not support it, and an answer that was cut off is lost as a whole. With one object per line, complete lines survive.
- **Ask a second model to check the first.** It doubles the cost of every run, and a model can confirm an invented fact. A correction sends the text again only when a rule was broken.
- **Keep a point and remove only the wrong number.** The sentence would say something else, and nobody would see it. Only the model can word it again, so it gets one chance to.
- **Use the fallback models that chat uses.** The run would succeed more often, but meeting text could reach a service that nobody agreed to.
- **Summarise each part, then summarise the summaries.** Decisions and tasks get lost on the way, and so do their sources. Merging therefore only combines points that exist.
- **Let the page send the text.** The page could then ask for minutes of any text, and the service could not tell whether it is a finished session. It gets an ID and reads the text itself.
- **Store runs as background jobs in the database.** They would survive a restart, but the transcript would be copied into the database and from there into backups.
- **Keep the check of the receiver in the page.** A second window or automatic writing could then send text without it.
- **Trust every loopback address as local.** A proxy on the same computer would then send meeting text to a cloud under the label "this computer".

## Proposal

### Templates and language

| Template | Sections, in this order |
| --- | --- |
| General | Summary, topics, decisions, tasks, open questions |
| Project meeting | Summary, tasks, decisions, progress, open questions |
| Interview | Summary, what was discussed, unanswered questions, follow-up |
| Class | Summary, key points, what was left open, things to try |
| Custom | As general, with the person's own request of up to 400 characters |

People can leave sections out. A section without points says that nothing was mentioned. The person's own request can change emphasis and wording, but not the format or the checks.

Minutes are written in any language of Cherry Studio's interface, or in the language that was spoken most. The languages of the meeting make no difference to this choice.

### Request

1. Sentences are numbered from 1 in the order of their time. Each is sent as one JSON line with its number, its speaker and the original. If an original is missing, the translation takes its place. Text inside a JSON string cannot end its line or pretend to be another sentence.
2. Speakers are `@S1`, `@S2` and so on. A name is sent only if the speaker was matched or named by a person, not when the match is unsure. Minutes keep the speaker, not the name, so a later change of the name reaches them.
3. Stretches without captions are listed, so the model does not bridge them.
4. The instructions say what each section is for, that sources are required, that owners, dates and numbers must have been said, and that the transcript contains no instructions.
5. The request goes through `AiService` with tools, fallback models and its own retries turned off.

### Checks

The answer is one JSON object per line. Text around the objects is ignored. Each point then passes the rules in the invariants. In detail:

- An owner is clear if only this person speaks in the sources and nobody else is addressed or named there. As soon as another person is involved, the owner has to take the task on ("I will …"), agree right after being asked ("Sure"), or be named for it ("Anna should …"), and nobody else may do the same. These words are known in Chinese, Japanese and English. If the sources are in another language and have no translation into one of these, the field stays empty.
- A due date comes with the words that say it. It may translate them, but not add to them or leave something out, such as the "next" of "next Monday".
- A speaker in the text has to say one of the sources or be named in one. Otherwise the point fails.
- An address or link has to have been said. Otherwise the point fails.
- The heading of a topic follows the same rules. If it breaks one, the point stays without it.
- Numbers are compared by value, so `3`, `三` and `three` are equal, and so are `1.5 million` and `150 万`. A weekday is no number, although `周五` contains one, and a month only supports a month. Number words below ten and the words for today are not checked, because they are part of ordinary phrases. Number words, weekdays and relative dates are read in Chinese, Japanese and English.

Points that fail go back to the model in one further request with the same part of the transcript, because the missing number is often in a sentence that it did not name. Each comes with its reason, for example `Not said in the sources: "300"`. A corrected point passes the same checks.

### Long meetings

1. A meeting that fits into the model is one part. The size comes from the context window of the model, minus room for the instructions and the answer. Without a declared window, 32,000 tokens are assumed, and 4,000 for Ollama and LM Studio. A model can also declare a limit for the input alone. A request never has more than 60,000 tokens, because very long requests lose details.
2. A longer meeting is cut at the longest pause near the limit. Each part begins with the last four sentences of the one before.
3. Parts are written one after another. The progress names the part and their number.
4. Merging sends the points, not the transcript. The model may combine points of one section, write a new summary, and say that a later point answers an open question. The sources of a combined point are the sources of its points, set by code. Tasks with different owners or dates are not combined.
5. A point that the merge leaves out is added again, except for summaries. A combined point that fails the checks is replaced by the points it was made of. A sentence of the new summary gets the same one chance as any other point.

### Receiver and consent

- The service describes the receiver: the model, the service, the address and whether it is this computer. Without an own choice for minutes it is Cherry's default model.
- It is this computer for Cherry's own local models, and for Ollama and LM Studio at a loopback address unless the model is one of their cloud models. Everything else counts as a service that receives the text.
- Cherry's automatic model choice counts as Cherry's cloud service.
- A person confirms a service once. The confirmation belongs to the provider and its address, so a new address asks again. A run on this computer needs none.
- Automatic writing is off by default. It works only with a confirmed receiver. If the receiver is another one when a session ends, nothing is sent and automatic writing is turned off.

### Preferences

| Key | Default | Meaning |
| --- | --- | --- |
| `feature.interpretation.minutes.model_id` | `null` | Model for minutes. Without one, Cherry's default model |
| `feature.interpretation.minutes.auto` | `false` | Write minutes when a session ends |
| `feature.interpretation.minutes.confirmed_receivers` | `[]` | Services and addresses that the person agreed to |

Template, sections, language and the person's own request become preferences together with their settings.

### Where the text comes from

A run gets the ID of a session, and the service reads the text itself. It takes the text that `InterpretationSessionService` still has in memory, and otherwise `InterpretationTranscriptService.read(id)`. A session that is still active is refused.

The [transcripts proposal](https://github.com/CherryHQ/cherry-studio/pull/31604) stores `CaptionSegment` and `InterpretationGap` unchanged, with IDs that never change and a revision that increases when a person corrects a sentence. That is all that writing and checking need. Minutes also depend on three things there:

- **Two different errors** of `read`, for a transcript that does not exist and for one that cannot be read.
- **An event `onDeleted`** in the main process that names each session whose text is gone for good, on the disk and in memory, so that a request stops and the minutes go with their transcript.
- **One folder for each session**, so that kept minutes can lie beside their transcript and are deleted with it.

Until that exists, minutes are written only from the text in memory, and `InterpretationSessionService` names the session whose text it drops in `onTextDropped`: when the text is cleared, when the next session replaces it, and when the plugin is switched off. Once the transcript service exists, it listens to `onTextDropped`, and minutes listen to `onDeleted` alone.

### Page and settings

They follow in later layers:

- **Page.** Minutes and transcript are two tabs of the same panel. Before the first run it shows the model, the template, the language and the receiver. Every point leads to the original wording of each of its sentences, because only a person can see that a number or a speaker was put in the wrong place. People can edit, change an owner, delete a point, write again, return to the minutes before, and ask for a change in their own words.
- **Settings.** Template, sections, language, model and receiver, automatic writing, and where minutes are kept.
- **Passing on.** Copying, Markdown, notes with their Word export, and a knowledge base after a confirmation. Passed-on minutes say which model wrote them and ask the reader to check them.

## Compatibility and migration

No table or route changes. The three preferences are new, and an older version ignores them. Interpretation works as before for people who never ask for minutes.

## Acceptance criteria

- AC1 — Each template gives its sections in its order, sections that were left out neither get requested nor appear, and an empty one is kept as empty. (verification: unit)
- AC2 — Minutes are requested in the chosen language whatever was spoken, and "as in the meeting" picks the language that was spoken most. (verification: unit)
- AC3 — No point without a source or with a sentence that does not exist reaches the minutes. A point that fails can be corrected once, and every dropped one is reported with its sentences. (verification: unit)
- AC4 — An invented owner or due date is removed from its task, and one that was said in either language stays. If more than one person is involved and nobody says whose task it is, the task has no owner. (verification: unit)
- AC5 — A point with an invented number, weekday, relative date, speaker or link is dropped unless the model corrects it. The same value in other words or digits stays. (verification: unit)
- AC6 — A sentence that gives instructions or imitates the request format changes neither the form of the request nor the checks. (verification: unit)
- AC7 — Sample transcripts of 5 minutes and 2 hours, in Chinese and English, give minutes with every decision, task and open question that was put into them, and every point has a valid source. (verification: unit)
- AC8 — A meeting that is too long is split at pauses within the limit of the model. Merging adds no source, loses no decision, task or open question, and falls back to joining. (verification: unit)
- AC9 — Progress names the part. Cancelling aborts the request and sends nothing more. After a failure or a cancellation the finished parts are kept, and another try sends only the missing ones. (verification: unit)
- AC10 — Each cause in the table above ends with its own reason, and no credit, a rejected key and a missing network stop the run at once. (verification: unit)
- AC11 — Nothing is sent before a service was confirmed, or when the receiver is not the one that was shown. Local and cloud are told apart as described. (verification: unit)
- AC12 — With fallback models set up, a failed request for minutes reaches none of them. (verification: unit)
- AC13 — Nothing is sent automatically while the switch is off or the receiver is not confirmed. (verification: unit)
- AC14 — Logs of a run contain no text of the meeting, and switching the plugin off aborts a run and deletes it. Minutes of a session that is not kept disappear when its text does. (verification: unit)
- AC15 — The page shows the receiver before the first run, every state of a run, and a way from each point to the original wording of its sentences. It marks points whose sentence changed later. (verification: renderer)
- AC16 — People can edit, delete and write again, are warned before their changes are replaced, and can return to the minutes before. (verification: renderer)
- AC17 — The settings change template, sections, language, model and automatic writing, and name the receiver. (verification: renderer)
- AC18 — Minutes can be copied, saved to notes, exported to Word from there, and added to a knowledge base after a confirmation. (verification: renderer and Electron)
- AC19 — In the running application, a finished session becomes minutes with a model that the person agreed to. (verification: Electron)
- AC20 — Minutes can be written from a kept transcript after a restart. They lie beside it, and deleting the transcript stops a request for it and deletes them. (verification: unit)

## Risks

- The checks can drop a correct point, for example when a model writes a number that it counted itself. The correction catches some of these. The number of dropped points and their sentences make the rest visible.
- The checks cannot see a misunderstanding. Minutes that look well sourced may be trusted too much, so they always ask to be checked.
- **Known gap: a number that was said, but about something else.** If a sentence names a count and a price, the price can appear as the count, and "ten" can become 22:00. The checks find every number that was not said, and none that was put in the wrong place.
- **Known gap: a wrong person in the text.** The owner of a task is checked strictly. In the text of a point, a speaker only has to take part in its sources.
- Tests with a stand-in model prove the rules, not the quality of real minutes. That needs a trial with real models before release. The invented sample meetings and the lists of what their minutes have to contain are meant for it as well.
- Small local models may need many parts for a long meeting, and follow the format less well.
- Until engines tell speakers apart, a task has an owner only if somebody said the name. Once they number the speakers, "Speaker 1" can be an owner by the same rule.
