# Agent Note: Tool activity in the conversation and requests in the composer

Status: proposed

English | [中文](2026-12-18-tool-timeline-and-composer.zh.md)

## Problem

Following one edit can require opening a Read result, finding a path inside an argument table and then guessing whether a diff refers to that edit or the whole turn. A shell can return a handle while its process continues. A later subscription event can arrive with no running tool at all. Repeating the same input and output panels obscures those differences. A second text field or a modal also makes it hard to tell who receives the next keystroke.

## Proposal

Keep observable work in the conversation. Give the existing composer a single, explicit recipient only when the user has a live request to answer. Apply this to shared Chat and Agent tools, nested activity, restored history and captured conversations. Preserve model context, stored results, permission policy, workspace access and runtime capabilities.

### A review example

After a timeout fix, the user sees a read of `src/net/download.ts:18`, an edit to `src/net/download.ts` with `+3 −1`, and the command `pnpm test download`. Opening the path shows the latest file. Opening the numbers still shows the first edit after another change. If tests continue in the background, the user can keep drafting. Only a separate request such as “How long should the timeout be?” changes what submitting the editor means.

### Reading a turn

A collapsed group shows progress, failures and outstanding decisions. Each supplied purpose stays with the call. The [tool grouping decision](../../implemented/feature/2026-12-18-tool-process-groups.md) distinguishes the status of a stretch of work from the summaries of operations inside it. Keep existing Chat and Agent expansion preferences and explicit user choices. Avoid a wrapper for one unambiguous call. Keep adjacent exploration together within its original turn and task. Writes, errors, user requests and prose break the group. Do not hide pending actions in collapsed details.

Start every row with one stable 14 px monochrome icon. Use a file, pencil, save, terminal, search or globe for the corresponding operation. Follow it with a quiet verb where needed, a recognizable target, a short outcome and an optional disclosure. This proposal partially revises [tool intent presentation](../../implemented/feature/2026-11-12-tool-call-intent.md) for titles only. Show the supplied `intent` once at the visible level and use the actual command or target in place of a guessed activity title. Preserve intent collection and reasoning visibility rules.

Replace skeletons, decorative emoji, avatars on colored tiles, stacked cards and routine success badges with text. Preserve user identities and real media. Distinguish preparing arguments, awaiting a decision, running, success, failure, refusal, cancellation and an ended turn with unknown outcome. Announce meaningful transitions only. Keep the type icon even on failure. Provide a concise reason and available recovery.

Follow [the design system](../../../../DESIGN.md) with `@cherrystudio/ui`, semantic colors, localized labels and reduced motion. Keep separate keyboard targets for disclosure, file, change and terminal. Text selection and context menus must not activate them. Reveal secondary actions on focus as well as hover. Preserve distinguishing path segments, errors and primary actions in narrow views. Decorative icons stay out of the tab order.

### What each tool leaves behind

| Operation | In the conversation | On demand |
| --- | --- | --- |
| Bash, PowerShell and terminal blocks | A single monospace surface with the real command, plain running text until output arrives, then a bounded tail. Start with six lines. Indicate empty success, exit code, failure and source truncation distinctly. | Expand the recorded command and log in one scroll area, preserving line breaks and copy fidelity. Open the matching terminal generation without rerunning, taking over or creating a PTY. Keep recorded output when the resource is gone. |
| Read | File icon, action and path with a reliable line or range. For text, large and lazy Reads, omit contents, statistics, placeholders and disclosure. For image Reads, render compact inline thumbnails directly in the conversation via lightweight media links while keeping clickable file navigation. | Open or reuse the right-hand file tab at the first requested line. Keep copy and error feedback. Never map a remote path to a local namesake. |
| Edit, MultiEdit, Write, notebook and patches | Show each affected path once and a separate signed delta or View changes action. Omit arguments, receipts and replacement text. | Path opens the current file. Delta opens this call's historical diff for that file. Group multiple files, preserve hunks, offer only the diff for deletions. Where no pane exists, expand just the diff in place. |
| Grep and Glob | Pattern, scope and a known hit count. | Distinct paths with short matching lines navigate to the source without repeating the search. |
| WebSearch | Query and known source count. | Ranked titles and domains with short snippets. Keep original citation targets when grouping duplicate URLs. |
| WebFetch | Title and domain for one page, per-page outcomes for several. | Open the original link through existing policy or inspect a bounded extract. Keep partial successes and errors. Avoid full pages, sensitive URL parameters and extra metadata requests. |
| Knowledge Base, memory, skills and discovery | Action, resource and reliable count. | Preserve citations, document navigation and permissions. Internal handles are never local paths. |
| Creation, configuration, schedules, notifications and diagnostics | Action, named target and relevant outcome. | Preserve identity, next run, managed changes, undo, download and existing navigation. Redact sensitive fields. |
| Generated media, conversions, QR codes and interactive artifacts | Present the actual content once. | Keep preview, save, authentication and dedicated interactions. Preserve hidden internal calls. |

Use the same evidence for the row, turn summary and Changes pane. Prefer a trustworthy patch or before and after pair. Keep partial snippets partial, especially with `replace_all`. A confirmed creation can count as all additions. An overwrite needs a baseline. A new body alone proves neither. Distinguish missing baseline, empty text, no change and deletion. Exclude unknown counts and mark partial totals. Never reconstruct a past edit from the later disk, a partial Read or the workspace diff. Review any optional creation evidence at the adapter boundary before changing persisted contracts.

For provider search, page open, in-page find and lazy results, distinguish explicit emptiness from unavailable sources. Bound plain text, withhold opaque ciphertext and expose readable errors. Keep unknown tools identifiable with bounded details and copy access.

### One composer for user decisions

Keep the same conversation width and one border in centered and docked layouts. Grow upward until the editor alone scrolls. Show removable files, selections and references above it when present. Keep add, mode and pinned tools on the left. Keep flat model selection, reasoning, usage, dictation and send or stop on the right as supported. Move secondary controls into overflow first. Preserve paste, drop, history, mentions, slash commands, queues and contextual notices.

Leave the question, command, permission scope, diff or Markdown in the transcript. If scrolled away, offer a link back to the request. Use the existing editing position for a response and label the recipient. Show only the action bar for decisions without text. Preserve normal drafts, references, selection and focus separately by session and request. Queue later requests with source and count. Never let them steal focus. Revalidate ownership, revision and liveness before submitting. Preserve failed drafts for retry. A resolved request becomes one read-only record, with sensitive answers withheld.

| Request | Behavior |
| --- | --- |
| AskUserQuestion | Honor single or multiple selection, required answers, back, skip and review. Accept free text or supplements in the main editor without a nested Other field. Validate before advancing. |
| Tool approval | Keep the complete command and working directory, file change or connector and destination visible with risk and actual grant scope. Offer only supported choices. Typing a refusal reason removes allow actions. Never let Enter approve accidentally. Preserve specialized computer-use review. Permission does not imply execution. |
| Plan | Treat mode transitions, Markdown, progress and approval as separate facts. A harness may enter and exit automatically. A mode change updates the mode indicator and leaves a short record. Render the plan once with normal headings, lists, code, tables, quotes and links in message flow. Keep the latest task progress separate. Only a live review request exposes approval or feedback for that revision. Typing feedback replaces approval. |
| MCP elicitation | Move supported immediate forms, URL requests, structured questions and background prompts out of modals into the owning composer. Keep schema constraints, choice controls and field errors. Use one editor for free text. Opening an external URL never confirms completion. Distinguish accept, decline, cancellation of this request and stopping the task. |

Keep the existing callbacks and editors behind `ComposerCore`. Immediate requests retain window, topic and request identity. For a background question, re-read the task and validate `taskId`, `questionDigest` and each question key before returning responses. Handle mixed URL and form requests. Reject stale, cross-window or already answered submissions. A false result never signals success. Never rerun the tool or send an ordinary draft to the server.

### Agent communication and subagent control

Keep session creation, search, reading, renaming, delivery and delegation in tool rows. Identify both endpoints, disambiguate similar names and open the appropriate session or child activity. Expand only permitted message content and attachments. Show the task, workspace and outcome for delegation. Keep workflow steps and Todo progress in their existing projections.

For `session_send`, distinguish accepted, delivering, consumed and failed. A consumed delivery can still have a failed or interrupted execution. Show a reverse reply only when correlated through `inReplyTo`. Never imply a wait when no reply was requested. Distinguish starting a subagent, sending, listing, waiting, interrupting, resuming, stopping and cancelling a delegation. A wait timeout says nothing about the task outcome. These events never switch the composer, install a recipient, intercept Send or introduce a control panel. Only a separate explicit user request uses the request path, retaining `originSessionId`, `requestId` and the applicable `approvalId` through `ai.agent.delegation.respond`.

### Long calls across turns

Background execution can begin immediately, follow a harness notification or follow an acknowledged manual promotion. Keep one row and its expansion state. While it runs the Agent can continue with other work. Display measured progress or a short status, with logs and navigation only when available. Promote manually only for eligible resources such as a running, turn-retained Bash pipe. Closing a preview, ending a turn and stopping a task have distinct effects.

Use the connection's replacement snapshot of active tasks and the per-task lifecycle events within their own identity rules. Require explicit driver correlation to update an originating call. Never join by command, order, time or coincident IDs. Claude Code and Grok ACP may supply task associations. Pi Durable may return a running execution and cursor. Respect each driver. Keep unmatched tasks in a separate lightweight row. Count each known task once. On disconnect or disappearance remove it from live counts and retain the last observation with unknown outcome unless a terminal result exists. Restore without replay or scroll jumps.

### MCP identity, tasks and events

Keep server instance and actual tool name visible through refusal, cancellation and failure. Use a locally bundled monochrome `currentColor` logo for a first-party connector or maintained preset verified by the host. Map stable service identity once, including services within one plugin. A rename keeps the mark. Re-evaluate a changed installation. Use the identity at invocation time. Require approved artwork, provenance and theme examples for new marks. Never infer identity from names, output, host substrings or arbitrary logo URLs. Use `McpLogo` for unverified history, missing assets or mixed servers. Preserve semantic icons for unbranded built-ins. A mark grants no trust.

Route using `ToolCallView.identity.mcp`. A third-party Read or Bash keeps its server and cannot inherit privileged local actions. Expand meaningful text, structured items, mixed media or resources first. Keep arguments and raw copy in separate on-demand details under existing redaction rules. Keep MCP Apps isolated, origin-confirmed and mounted once, with recovery on failure.

| Signal | Where it appears |
| --- | --- |
| Progress | Update the original call by `callId`. Progress alone creates no task. |
| [MCP task](2026-12-16-mcp-tasks-agent-native.md) | A fast result stays inline. When the service returns a detached handle, follow the local task and check server and session ownership. The current session fast path defaults to 15 seconds and may detach for interaction. Never impose this timer on Chat or other harnesses. |
| Task status | Show working, input required, completed, failed or cancelled. Offer a response only for a live user question. Submission waits for authoritative status. Cancellation stays pending until confirmed. A deliberate list, status or cancel tool gets its own row. Internal polls do not. |
| Task wakeup | Preserve a short, time-ordered receipt only for an actual delivery. Link back when possible. Avoid repeating a large result or offering a second submit button. Preserve the original receipt after later updates. |
| [Event subscription](2026-12-16-mcp-events-agent-native.md) | Discovery, watch and unwatch are individual operations. Keep explicit approval for creating a dynamic watch. A successful subscription is finished work. Leave pause, resume and deletion in automation management. |
| Event batch | Show source, kind, scope, time, count and truncation in the receiving session only. A session watch wakes that session. An Agent watch can open or reuse a session without taking focus. Deduplicate actual deliveries by identity. Show read-only payloads separately from instructions. Each follow-up tool has its own record and authorization. |

### Ownership and delivery

Build on [tool rendering](../../implemented/architecture/2026-12-14-tool-render-unification.md) and [result storage](../../implemented/architecture/2026-11-09-tool-result-projection-boundaries.md). Keep `projectToolCall`, `resolveToolRoute` and `ToolPartRenderer` as the shared path. Use cheap headers and lazy bodies. Remove redundant shells as each family migrates. Keep [terminal ownership](../architecture/2026-11-14-shared-agent-terminal.md) and [diff review](../architecture/2026-12-15-host-diff-surface.md) in the host. Use the existing session task views, `McpTaskService` and `McpEventSubscriptionService`. Do not add a renderer scheduler, per-row server catalog, persistent SVG, eager result reads or a second router.

1. Capture equivalent baseline scenes. Establish the shared row with Read. Check lazy mounting, grouping and focus before migrating families.
2. Cover ordinary composition, explicit decisions and read-only history. Verify Agent communication independently with two sessions.
3. Connect shell output and cross-turn work. Check manual promotion on an eligible terminal and a runtime with no promotion capability.
4. Align per-call and turn diff evidence, then migrate search, fetch and citations.
5. Exercise branded and unverified connectors, tasks, event delivery and Apps. Finish remaining built-ins and extensions. Remove obsolete paths only after checking their consumers. Keep each family independently revertible.

## Alternatives considered

A generic input and output card repeats data and encourages eager loading. A second live terminal per message duplicates process ownership. Guessing edits from current disk or identity from display names gives plausible but wrong results. Separate approval modals and nested reply fields compete with the active draft. Treating every wakeup as a tool completion loses the source and destination of unsolicited events.

## Acceptance criteria

- AC1 — Every tool starts with its stable icon. Intent appears once. Streaming respects manual collapse. Failures and decisions remain discoverable when collapsed. (verification: renderer, Electron)
- AC2 — Exercise preparation, execution, approval, completion, failure, refusal, cancellation and unknown outcome. No skeleton, stuck running state or duplicate approval appears. Retain the full operation for review. (verification: renderer)
- AC3 — Text, large and lazy Reads show no body, statistics or dead disclosure. Image Reads render compact inline thumbnails via lightweight media links without raw base64 JSON. Relative and Windows paths, spaces and line targets navigate correctly. Unavailable files give feedback. (verification: renderer, Electron)
- AC4 — Exercise first output, empty success, multiline, oversized, failing, truncated, background and historical commands. Open the original terminal without rerun or takeover. Missing resources leave recorded output and no dead action. (verification: renderer, Electron with a real terminal)
- AC5 — Edit one file twice. Both paths open its current state and each delta shows its own change. Exercise multiple files, deletions, empty text and multiple hunks by keyboard and pointer. (verification: renderer, Electron)
- AC6 — Verify creation, overwrite, unknown baseline, no change, failure and cancellation. Rows, turn totals and Changes agree. Unknown writes never count as all additions. No fabricated line numbers or raw receipts appear. (verification: diff model unit tests, renderer)
- AC7 — Exercise single, multiple, duplicate, partial, empty, failing, encrypted, textual and deferred sources. Citations keep their original targets. No extra web request occurs. (verification: renderer, Electron)
- AC8 — Cover success and failure for each built-in family. Creation, management, navigation, questions, approval, QR and artifacts remain usable. Third-party namesakes retain their identity. (verification: renderer, Electron)
- AC9 — On identical long streaming histories compare mount counts, requests, scroll position and interaction latency. Collapsed heavy viewers have zero mounts. Text Reads fetch no result detail; image Reads use lightweight media resource links without streaming raw base64. No additional per-row terminal subscription or workspace read occurs. (verification: renderer counters, Electron trace)
- AC10 — Compare each changed family before and after in light and dark themes, narrow panes, keyboard use, long paths, English and Chinese, reduced motion, restoration and capture. No clipping, lost focus, duplicate body or unusable action occurs. (verification: Electron)
- AC11 — MCP calls retain their mark, server and tool on rejection or cancellation. Namesakes stay distinct without unintended local actions. Streaming and completion respect disclosure state. Text, structured, mixed, deferred and raw copy paths work. (verification: renderer, Electron)
- AC12 — Respond to or cancel a waiting task. Status changes without replay on restore. An MCP App mounts once per call with origin confirmation, isolation, independent interaction and retry. (verification: renderer, Electron)
- AC13 — Verified first-party marks survive renames, different operations and state changes. Custom namesakes, absent assets and unverifiable history use the fallback. Mixed groups stay neutral. Check both themes and narrow views with no remote history icon requests. (verification: renderer, Electron)
- AC14 — Exercise centered and docked Chat and Agent composers with multiline input, attachments, pinned tools, queue, send and stop. Model selection stays inside. Primary actions fit narrow panes. (verification: renderer, Electron)
- AC15 — Exercise single and multiple selections, supplements, back, skip and validation per request. Failure preserves the draft. History is read-only and omits sensitive values. (verification: renderer, Electron)
- AC16 — Command, file, MCP and child approvals show origin, full target, risk and scope. Refusal text cannot approve. Approval cannot imply successful execution. (verification: renderer, Electron)
- AC17 — Plain plan text offers no approval. A review exposes the full plan and preserves feedback history. Updates and deletions keep counts correct without repeating content or granting permission. (verification: renderer, Electron)
- AC18 — Concurrent requests, session switches, racing replies, expiry, IME composition and retries leave only one actionable input area. Restore the draft, references and focus. Historical controls cannot run again. (verification: renderer, Electron)
- AC19 — Exercise automatic entry, automatic exit, plain Markdown and explicit review. Only a real request activates decisions. Long plans read like prose without duplication. Feedback targets the original request. (verification: renderer, capable harnesses)
- AC20 — Immediate forms, URL authorization, background questions and structured prompts use the owning composer once. Invalid, declined, cancelled, expired, cross-window or changed questions cannot leak drafts, submit incorrectly or replay tools. (verification: renderer, Electron, MCP test server)
- AC21 — Distinguish acceptance, processing, consumed failure, failed delivery, no-reply policy and correlated replies. Separate wait, interrupt, resume, stop and delegation cancellation. Communication and child controls leave the composer, draft, focus and Send untouched. (verification: renderer, two Electron sessions)
- AC22 — Questions, feedback and approvals use one editor and the original recipient. No nested Other field appears. Refusal or plan feedback cannot approve. Restore message, attachments and focus per session. (verification: renderer, Electron)
- AC23 — A promoted long call retains one row. Direct background start and manual promotion never rerun it. Limited harnesses expose no invalid actions. Ending a turn or continuing chat cannot imply task completion. (verification: renderer, real terminal, driver contracts)
- AC24 — Identical concurrent commands, unlinked tasks, snapshot replacement, disconnects and late history never cause false associations, double counting or false success. Preserve focus, drafts, scroll and disclosure. (verification: renderer, two Electron sessions)
- AC25 — Distinguish fast results, progress alone, detachment, input, cancellation races, failure, recovery and actual wakeups. Only real notifications produce receipts. Linked calls and receipts are navigable without duplicate submissions or remote reads. (verification: MCP test server, Electron)
- AC26 — Exclude established watches from running counts. Deliver a batch once in the correct current, new or reused session. Follow-up calls have separate records and authorization boundaries. (verification: MCP test server, multiple Electron sessions)
- AC27 — Flag truncated batches. Remote images, links, fake instructions and forms in event data cannot cause network access, grants, composer switches or automatic sends. (verification: renderer)

## Risks

Sparse history trades precision for honesty. An unknown baseline may reduce reported totals, and an unverified connector may lose its mark. Keep those omissions visible and review any new metadata separately. Moving a decision away from its evidence can obscure risk on long turns. Keep the origin and return link visible and recheck the exact request at submission. Late events can otherwise overwrite a newer task or draft.
