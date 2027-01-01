# Agent Note: Cloud engine for live interpretation

Status: proposed

English | [中文](2026-12-31-cloud-interpretation-engine.zh.md)

## Problem

The local engine interprets between Chinese and English, and needs two models and about 2 GB of free memory. People who speak another language, or whose computer is too small, have no engine. The session contract allows for cloud engines, but the only one replays an invented conversation.

A cloud engine brings questions that a local one does not have. Sound leaves the computer, so people must be able to see where it goes. Connections break in the middle of a sentence. The service can refuse a key, an account or too many requests. And a session of hours outlives any single connection.

This note covers the engine and what it needs from the windows around it. Playing translated speech, a list of special words, copying a speaker's voice, the settings page and the caption window are separate work.

## Current behavior and evidence

- `InterpretationEngine` is the contract from the [session decision](2026-12-30-live-interpretation-session.md). It knows cloud engines, the status `needs-key` and the gap `connection-lost`. It has no reason for a wrong key, an account without credit or too many requests.
- The [local engine](../../implemented/feature/2026-12-31-local-interpretation-engine.md) never hands over to a cloud service. This note keeps that rule and adds the opposite one.
- `ProviderService` stores providers, their addresses and keys. `dashscope` ("Qianwen AI platform - CN") and `qwencloud` ("Qwen Cloud") are built in, whatever region the app runs in. Both are Alibaba Cloud and speak the same protocol.
- `NodeProxyBackend` already sends WebSocket connections of the main process through the proxy from Cherry's settings.

The documentation of `qwen3.8-livetranslate-flash-realtime` was read on 2026-12-31: the [guide](https://help.aliyun.com/zh/model-studio/qwen3-5-livetranslate-flash-realtime), [client events](https://help.aliyun.com/zh/model-studio/live-translator-client-events), [server events](https://help.aliyun.com/zh/model-studio/live-translator-server-events), [limits](https://help.aliyun.com/zh/model-studio/rate-limit), [prices](https://help.aliyun.com/zh/model-studio/model-pricing) and [regions](https://platform.qianwenai.com/docs/developer-guides/getting-started/regions). Nothing has been tried against the service yet.

| Question | What the documentation says |
| --- | --- |
| Connection | `wss://<host>/api-ws/v1/realtime?model=…` with the API key as bearer token. The host is the one that chat requests use. |
| Regions | Beijing and Singapore. A key only works in its own region. |
| Languages | 60, each into each. The spoken language is always detected and cannot be set. One target language for each connection. |
| Sound | 16 kHz mono PCM, sent without a break. The service finds utterances and speakers itself. |
| Text | Original and translation arrive as additions, each under its own ID. An event links the two. Their order is not fixed. |
| Times | Start and end of each utterance, counted from the first sound of the connection. None for words. |
| End | `session.finish` completes what is open, then `session.finished` arrives. Without it the last utterance is lost. |
| Long silence | The service closes the connection when 60 seconds of sound had no meaning, and expects a new one. |
| Session length | No limit is named. |
| Limits | 10 new connections and 100,000 tokens a minute. |
| Price | Sound costs 7 tokens a second, silence nothing. Beijing: ¥40 per million tokens of sound and ¥100 of translated text. Singapore: $7.5 and $20. The original is free. |
| Translated speech | On request, as 24 kHz PCM in 29 of the 60 languages: ¥160 or $30 per million tokens, 12.5 tokens a second. |

An hour of speech in one direction costs about ¥1 for the sound, and about as much again for the text if it has 10,000 tokens. That number of tokens is an assumption.

## Bounded context and domain model

- **Service** — a company's live translation and the region that receives the sound, for example Alibaba Cloud in Beijing.
- **Link** — one connection to a service. It hears everything and translates it into one language.
- **Utterance** — what the service reports as one piece of speech by one person: times, speaker, original and translation. An utterance that is shown is one caption segment.
- **Lane** — one target language of the session and the links that serve it, one after another. One direction has one lane, two directions have two.
- **Answered position** — how much of the sound has reached the service, asked with a ping every second. It is an estimate: the connection answers, which does not prove that the sound was recognised. Sound after it may not have been heard.
- **Held sound** — sound that waits for a link, and sound from one second before the answered position. At most ten seconds.

For example, a session interprets between Chinese and English. Both lanes hear Lin say a Chinese sentence. The lane into English shows it with its translation. The lane into Chinese recognises Chinese as its own target and shows nothing. Then the network drops for four seconds. Lin's open sentence ends with the words that had arrived, both lanes connect again, send the held sound, and the captions go on. The moment between the last word and the answered position is reported as a gap.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Lanes, held sound, reconnecting, gaps, which lane shows an utterance, segments | The shared part in `src/main/ai/interpretation/cloudEngine` | Knows no protocol |
| Messages, connection, pairing original and translation, reading errors | A link for each protocol | Reports utterances and failures. Never reconnects by itself. |
| Address, key, and whether the provider is switched on | `ProviderService` | The engine reads them when a session starts and when somebody asks for its status. It stores nothing. |
| Session states and the transcript | `InterpretationSessionService` | Unchanged |
| Choosing the engine and its languages, and entering a key | The plugin's pages and Cherry's provider settings | The engine only names the provider and its price page |
| Showing where the sound goes | The caption window and the plugin's pages | The engine only reports the service |

## Invariants

- Sound is sent only while a session with this engine listens. None is sent before a start, while paused, or after an end. Asking for the status opens no connection.
- A session keeps its service, its address and its key until it ends. No failure leads to another engine, another provider or another region.
- The key is only sent to a known address of the service, over an encrypted connection.
- Neither the key nor recognised or translated text appears in a log or an error message.
- An utterance appears in one lane only, and never disappears after it was shown.
- Sound that the service may not have heard is sent again or belongs to a gap.
- Nothing from a link that was given up changes the captions.
- Held sound is limited. Memory does not depend on how long a session is.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| No key, no active key, or the provider is switched off | Status `needs-key`, with the provider | Provider settings |
| The provider's address is not one that offers live translation | Status `unsupported-provider`, with the provider | Provider settings |
| Wrong key | `failed` with `key_invalid` | Provider settings |
| The account has no credit or its free quota is used up | `failed` with `no_credit` | Top up with the service |
| The account may not use the model | `failed` with `access_denied` | Activate the model with the service |
| Too many requests at the start | `failed` with `rate_limited` | Wait, then start again |
| No connection at the start within ten seconds | `failed` with `connection_lost` | Start again |
| The connection breaks, or the service does not answer a ping within five seconds | `reconnecting`. Open utterances end with what had arrived. Sound is held. | Automatic: at once if the connection had lasted ten seconds, then after 1, 3, 10 and every 20 seconds |
| The connection returns | Sound after the answered position is sent, and the second before it if nobody was speaking. Speech that was not recognised or not translated before the break is reported as one `connection-lost` gap. Then `running`. | None needed |
| The service closes after 60 seconds without speech | Connected again at once. There is no gap and no `reconnecting`, because nobody was speaking. | Automatic |
| Too many requests while reconnecting | The next attempt waits as above | Automatic |
| No connection for five minutes | The gap, then `failed` with `connection_lost` or `rate_limited`. The captions stay. | Start again |
| One lane breaks in a session with two directions | `reconnecting`, although the other lane goes on. What that lane shows is not missing. | Automatic |
| The service could not recognise or translate an utterance | The utterance ends with what it has, and a `not-recognized` or `not-translated` gap | None needed |
| Pause | The links finish their open utterances and close. Late answers still count. | Resume opens new links. Sound waits for them. |
| The direction changes | As with a pause, but new links take over from the same moment. No sound is lost. | None needed |
| Stop | The links finish. What is not ready after 4.5 seconds becomes a gap, because the session service waits for five. If a service answers pings but never says that it has finished, that is all sound after the last thing it recognised. | None needed |
| The session ends in any way | All connections close at once | None needed |

## Falsifiable assumptions and revisit conditions

The first run with a real key has to check these, and each can change the design:

- **The service accepts sound faster than it was spoken** for the ten seconds that are held. Otherwise held sound has to be sent slowly or dropped as a gap.
- **Both lanes cut and recognise speech alike.** They hear the same sound, but nothing promises it. Revisit if utterances appear twice or are rescued often.
- **Speech that is already in the target language comes back unchanged.** With one direction it is shown that way, as the local engine does.
- **The service answers WebSocket pings**, as the standard asks. Otherwise a working connection would count as lost after five seconds.
- **A service that answers pings also recognises speech.** If recognition alone stands still, the captions stop without a message, and the gap is only reported at the next pause or stop. Revisit if the first runs show such a case.
- **Errors look alike in every place.** Only two closing messages are documented. The engine therefore reads the HTTP status, the error event and the closing message with the same rules.
- **The service finds good utterances.** They cannot be shorter than its own pauses allow. Revisit if one person talking without a break fills a caption for too long.
- **Keys of the two platforms work at the addresses that chat uses.** The documentation says so for the region, not for this model.

## Alternatives considered

- **One connection for two directions, changing the target when the language changes.** It would cost half. The language is only certain at the end of an utterance, when it is too late, and the documentation does not describe a change in the middle of a connection. OpenAI also advises one session for each direction.
- **Two-way only between languages with different scripts.** They can be told apart after a few words, others only when the service names the language at the end of an utterance. Offering them late is better than not at all, and a note says so where the languages are chosen.
- **One engine that picks the provider.** A removed key would silently move the sound from Beijing to Singapore. Two engines make it a choice.
- **An own key for interpretation.** People would enter the same key twice, and it would be stored in a second place.
- **Accept any address.** Relays rarely support this protocol, and the name of the receiver would be wrong.
- **Send again everything since the last word.** It might recover a second of speech, but write other words twice.
- **Drop sound while disconnected.** Simpler, but every reconnect would cost words, also the ones that the service itself asks for.
- **Keep the connection open while paused.** Resuming would be faster, but an open line to a service is not what a pause promises.
- **The `qwen3.5` model.** It accepts a fixed spoken language, but cannot tell speakers apart and costs the same. Its events have other names.
- **Alibaba's own SDK.** None of the official ones is for Node.

## Proposal

1. **Shared part.** A run that owns lanes, held sound, reconnecting and gaps, and turns utterances into segments. It gets a function that opens a link for a target language.
2. **Qwen link.** The protocol above over the `ws` package, with `speaker_detection` and text output.
3. **Two engines.** `qwen-live-translate` uses the provider `dashscope`, `qwen-live-translate-intl` uses `qwencloud`. The address decides the region and the name of the service, for example "Alibaba Cloud (Beijing)". Regions without the model count as unsupported addresses.
4. **Languages.** All 60 into each other. With one direction, everything that is heard is shown. With two, an utterance belongs to the lane that does not already speak its language: decided after four words or characters if the scripts differ, otherwise by the language that the service names. An utterance that both lanes took for their own is shown once both are complete.
5. **Contract.** Cloud engines name their `providerId`, so that a window can lead to its settings, and the `pricingUrl` of the service. The status gains `unsupported-provider`. Reasons gain `key_invalid`, `no_credit`, `access_denied`, `rate_limited` and `provider_unsupported`, each with a text in every language.
6. **What the caption window needs.** Its [Spec](2026-12-30-interpretation-caption-window.md) asks to decide again where the destination is shown before the first cloud engine arrives. It then has to:
   - show a cloud sign and `state.engine.service` beside the captions, outside the toolbar, in the phases `starting`, `running`, `switching` and `reconnecting`, without a time limit and readable on a faint background;
   - say while paused that no sound is sent, and remove the sign when the session has ended;
   - give screen readers the full sentence, "Audio is sent to …";
   - offer "Open provider settings" for the reasons `key_required`, `key_invalid` and `provider_unsupported`, using `state.engine.providerId`.

   Everything needed is in each `state` event and in the snapshot. This engine should not reach people before the sign exists.
7. **What the plugin's pages need.** They show only the cloud engines that have a key, and one entry that leads to the setup when none has. The status is read again when people come back from there. The engine's card says that both directions cost about twice as much, and links to the service's prices instead of naming one that can change. The languages are chosen in a menu with a search field, which the caption window can use as well. For two directions between languages with the same script, a tooltip there says that the captions wait for the end of an utterance.
8. **Translated speech later.** A link can ask for speech as well, and would then report sound that belongs to an utterance. The engine says `speech: false` until something plays it. Speech costs about seven times as much as text, and it must not be heard by the microphone again.
9. **OpenAI next.** `gpt-realtime-translate` also has one target language for each connection, takes sound without a break and sends additions, so it needs a second link and no change to the shared part. Its link has to convert the sound to 24 kHz and cut utterances itself, because its text has times but no IDs, speakers or languages.

## Compatibility and migration

Nothing is stored and no preference is added. New values of status and reason only matter to the windows of this feature, which are not released.

## Acceptance criteria

- AC1 — With an active key the engine is ready; without one, or with the provider switched off, it reports `needs-key`, and with an address that has no live translation `unsupported-provider`. Both name the provider, and no connection is opened. (verification: unit)
- AC2 — Each of the 60 languages is offered into every other one, and the region that receives the sound follows from the address in the provider's settings. (verification: unit)
- AC3 — An utterance becomes one segment with times and speaker, whose original and translation only grow until it is final, whichever of them arrives first. (verification: unit)
- AC4 — With two directions each utterance appears once, in the lane for its language; if the scripts are alike it waits for the language, and an utterance that no lane claims is still shown. (verification: unit)
- AC5 — Sound is sent only after the service has accepted the settings and only until a pause, a stop or a failure; all connections are closed afterwards. (verification: unit)
- AC6 — After a lost connection the captions go on with unique segments, up to ten seconds of sound are sent late, and late answers of the old connection change nothing. Sound that was sent again and recognised is no gap. Speech that stays unrecognised or untranslated, and sound that no longer fitted, is reported as one gap before the connection counts as restored. (verification: unit)
- AC7 — When the service closes a silent connection, a new one takes over without a gap. (verification: unit)
- AC8 — A wrong key, no credit, a refused model and too many requests each lead to their own reason, in a refused connection, an error event or a closing message, and never to another engine. (verification: unit)
- AC9 — Pausing finishes the open utterance and closes the connection, resuming and changing the direction lose no sound, and neither waits for the service. (verification: unit)
- AC10 — Stopping completes the last utterance, ends within five seconds even if the service never answers, or only answers pings, and reports what is missing. (verification: unit)
- AC11 — Logs and errors contain neither the key nor any caption text. (verification: unit)
- AC12 — Every new reason has a text in every language. (verification: typecheck and i18n check)
- AC13 — A recorded run against the real service shows that the protocol, the errors and the assumptions above hold, and measures delay, errors and cost beside the local engine. (verification: recorded run)

## Risks

Nothing was tried with a real key, so an assumption may fail and change the part that deals with it; AC13 stays open until then. Two directions cost twice as much. The engine's card says so, but not how much a session has cost. Two-way interpretation between languages that share a script shows each utterance only when it is complete. Every connection counts speakers on its own, so one person can appear as two after a reconnect or in the two directions. The documentation names no limit for the length of a session, and only a long run can show one. The service can change its protocol or end the model at any time.
