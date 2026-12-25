# Agent Note: Tell Pi Durable models the user's local date

Status: implemented

English | [中文](2026-12-17-pi-durable-local-date.zh.md)

## Problem

Pi Durable sent the model no current date. A scheduled "hourly tech news" run searched for today's news and reported a release from exactly one year earlier as new. The bundled Claude Code CLI attaches a UTC date on its own; Pi Durable had nothing.

## Decision

`buildDurablePrompt` adds a `current_date` prompt section after `plugin_context`. It holds the local date, weekday, IANA time zone and UTC offset, and no time of day. Isolated subagents keep it. pi-durable renders sections before each request and records only the sections that changed. A fresh, cleared, forked or compacted context gets the date in its full baseline. A running conversation gets a one-section patch when the local date changes. The prompt preview shows the section as the read-only "Current date" block.

## Alternatives considered

- A date line prepended to each user turn. Per-turn time makes models mention the time unprompted. The prefix also stopped the runtime from recognizing `/goal`, and detecting a context reset meant reading compaction and clear parts from the previous message (#27564).
- A date line on the first turn and on a local date change, derived from the previous message's `created_at`. It keeps the coupling to user text and the reset detection, while the harness already diffs sections.
- Date and time. A value that changes on every request rewrites the system prompt each turn and defeats prompt caching.
- The same section on Claude Code. Its CLI already attaches the UTC date and a date-change notice, so this change leaves it alone.

## Consequences

Most providers do not accept mid-conversation system messages, so pi-ai folds the date patch into the leading system prompt. Each conversation then rebuilds its prompt cache at most once a day. Between local midnight and the UTC date change, Pi Durable and Claude Code can see different dates. The date uses the main process's time zone at request time.

## Verification

- Regression — `durablePromptPreview.test.ts` "shows the user's local date, not the UTC date": catches a missing date or a UTC date at 00:01 in Asia/Shanghai; it failed when the formatter used UTC getters.
- Regression — `durableDesktop.test.ts` "builds an isolated childAgentConfig with only workspace context, cwd and the date": catches the section dropping off roots or subagents.
- Regression — `PiDurableRuntimeConnection.native.test.ts` "patches only plugin_context when transitioning between absent and present without rewriting other sections": catches later turns re-sending unchanged sections, the date included.

In a dev instance on Pi Durable with DeepSeek V4.1 Flash, a new conversation answered "2026-12-17, Thursday" without tools, and the next unrelated answer did not mention the date. The day-change patch was not observed live.
