# Agent Note: Keep Agent slash commands out of Cherry conversation history

Status: proposed

English | [中文](2026-11-28-agent-slash-command-submission.zh.md)

## Problem

The Agent composer sends most slash commands as ordinary chat input. Main reserves a user message and an assistant reply before the runtime can say what the command did, and the composer remembers the command for ArrowUp. The existing direct compaction route avoids those writes. The runtime's `locally-handled` receipt arrives too late to apply this policy consistently.

## Proposal

Use the current session's command catalog to recognize slash invocations from the Agent composer. Use the same lookup for typed and Quick Panel commands. Keep unrecognized text and paths on the normal message route. Revalidate the command and selected session context in Main before execution. If a recognized command becomes unavailable, report failure and keep the draft.

Dispatch before ordinary message admission and before recording input history. The command text stays out of Cherry user messages, input recall, and conversation reference history. Use a command request identity to correlate execution and any native echo. Retain the existing message tree for real replies.

The concrete runtime owns execution. Pi and Pi Durable retain their goal behavior, Codex uses its native controls or turns, and Claude and ACP may transport the command through native user input. Opening that transport is insufficient evidence of model execution. The same command can have different outcomes depending on its arguments or runtime state, so use actual execution evidence instead of a static loop flag. Keep the existing [goal policy](../feature/2026-10-11-agent-runtime-goal.md) and [native compaction contract](../simplification/2026-11-12-native-agent-compaction.md).

A recognized `/plan` followed by a task enters ordinary message admission and keeps the original input. Bare `/plan` and declared control arguments such as Codex `/plan off` use command dispatch. The composer localizes the planning action's label while inserting the native command. An empty session rejects `/compact` with feedback and keeps the draft.

Return local command results through feedback. When a command starts model work, preserve its real reply and run lifecycle on the selected branch without adding a user message for the invocation. Reopening the session preserves the reply and excludes native command echo from Cherry projection. Native transcript retention follows the harness protocol.

Retain confirmed native context transitions, including consecutive resets at the same conversation position. A context boundary can carry native binding identity without storing the command text or fabricating a reply.

Use the Agent composer's existing Quick Panel to complete command names at the start of a draft. A command can advertise a structured `subcommands` list in the session catalog. Use those entries to complete the first argument after an exact command, and end subcommand completion when the user begins typing free-form arguments. The runtime that owns a command supplies its candidates. Pi and Pi Durable expose the goal actions they parse, Codex exposes its own goal actions and `/plan off`, and native catalogs without structured candidates still complete the command name.

Tab, Enter on a highlighted candidate, and clicking a candidate insert its text in the draft. The user submits through the existing send action. Completion replaces the active token, preserves text and attachments outside it, and follows existing IME and dismiss behavior.

Opening or reactivating an ordinary interactive ACP, Claude Agent, local Claude Code, or Codex conversation refreshes its live command catalog through the existing connection path. Main reuses an available connection or joins the in-flight open or restore. Claude reads the SDK catalog, and an active Codex connection requests a new Skill listing. A historical, archived, or inactive view does not start a runtime to read commands. Pi and Pi Durable read their builtin catalog.

Pi and Pi Durable also offer `/skill:<name>` from the managed and workspace Skill sources available to the session. Their existing Skill selection rules determine eligibility. Cursor offers the same syntax for user and project Skill folders that Cursor documents. Cherry reads the Skill descriptor for the candidate name and description, and asks the Cursor agent to read the selected descriptor using its existing tool permissions. The Cursor SDK does not expose native Skill discovery or invocation. Native ACP catalogs continue to come from the harness.

Submitting `/skill:<name>` creates an ordinary user message and records its text in input recall. At model submission, Pi, Pi Durable and Cursor resolve the Skill against the current session and pass the descriptor reference and arguments to the model. An unavailable Skill is sent as the original user text.

Antigravity publishes both Skills and controls as `/<name>` in the same ACP catalog. Its adapter keeps verified native controls on the command route and marks the remaining entries for ordinary message admission. Main checks the live entry and connection before returning that routing decision. Cherry saves the original input and sends it to Antigravity for native expansion.

Runtime catalogs identify Skill entries from harness metadata, dedicated Skill catalogs, or a reserved native syntax. Selecting a Skill in the Quick Panel uses the Skill icon and inserts a token with its native invocation as prompt text. The draft retains the Skill identity without binding a Cherry-managed Skill. Main admits confirmed Skills as ordinary user messages. Entries without a Skill identity continue through command dispatch. Each local preset declares its Skill source and invocation form, or records why its catalog is unavailable. OpenCode and Amp offer `/skill:<name>` from their native Skill catalogs and route the selected name through the runtime's Skill tool in the normal prompt turn.

Runtime packages declare how to discover and execute their commands through the common runtime contract. The packages supply native command metadata and declare offline lookup, live push, or live query as applicable. Pi and Pi Durable share metadata with the goal parser, and generic ACP adapters share the protocol's command push. Main resolves the active connection, branch, and authorized Skill sources. Offline readers receive explicit workspace and Skill inputs. Native pushes and query results update the current connection's catalog. The Composer and Channel help can read the published snapshot without opening a runtime.

The Composer retains the identity of a selected or recognized command in its draft. An outdated catalog or a removed command leaves that draft available. Main verifies command identity, session and current branch or connection before dispatch.

Main coordinates one execution entry point. A runtime receipt confirms that the command was handled locally or that the runtime accepted it. Actual model replies and run completion continue through runtime events. Skill source resolution is shared between the Pi connections and their catalog. Cursor owns its compatibility discovery.

## Alternatives considered

- Filter command text only in the renderer. This leaves command rows in the product tree and input history and can change which input a later replay treats as conversation.
- Assign each command a static loop flag. The flag cannot describe argument-dependent commands such as Codex `/plan` or prove what a dynamically discovered command did.
- Extract subcommands from the native argument-hint string. Hints can describe arbitrary text or runtime-specific syntax, so parsing them can suggest invocations the runtime never advertised.

## Acceptance criteria

- AC1 — A known command typed or selected in the Agent composer executes without adding a Cherry user message or an ArrowUp entry. Unknown slash text still submits as ordinary text. (verification: renderer and Electron — implementation owner)
- AC2 — Pi and Pi Durable goal controls, native compaction, and Codex control commands retain their effects and report local results without a synthetic conversation reply. (verification: runtime and Main — implementation owner)
- AC3 — Claude and ACP commands still reach their native input interface. A command that produces a model reply remains streamable and readable after reopening, with command echo absent from Cherry history. (verification: native runtime and Main — implementation owner)
- AC4 — A stale command catalog or changed connection cannot send a recognized command as ordinary chat or execute it on a different branch. Rejection leaves the draft available. (verification: Main and renderer — implementation owner)
- AC5 — Consecutive native resets preserve the latest binding for later input and reopen, including when no normal message separates the resets. (verification: Main and native runtime — implementation owner)
- AC6 — A typed prefix such as `/go` completes to the matching catalog command. Choosing a completion changes the draft only, and text outside the active token remains intact. (verification: renderer and Electron — implementation owner)
- AC7 — A space after `/goal` opens the selected runtime's subcommand candidates. Typing `/goal pa` filters them to `pause`, and choosing it leaves `/goal pause` ready to send. Codex excludes Pi's `edit`, `rounds`, and `budget` candidates. (verification: catalog and renderer — implementation owner)
- AC8 — Unknown slash text, a new argument after the first, and a native command without subcommand metadata do not open subcommand completion. Escape preserves the typed draft. (verification: renderer — implementation owner)

- AC9 — Activating or returning to an ordinary Claude or Codex conversation updates the displayed command descriptions from the current connection. Codex sees updated Skill metadata on return. Browsing read-only history or an inactive view opens no connection for this purpose. (verification: renderer, Main and native catalog — implementation owner)

- AC10 — Pi and Pi Durable complete available Skill names and descriptions. Cursor completes user and project Skills from its supported folders. Selection changes the draft only. Sending a Skill invocation saves a user message and an ArrowUp entry. The model receives the current descriptor reference and arguments. If the Skill is unavailable at submission, the model receives the original user text. (verification: catalog, runtime, and renderer — implementation owner)

- AC11 — Reading a command snapshot, including from Channel help, leaves an idle or disconnected runtime closed. Explicit activation of a live-capable driver refreshes the catalog, and a late result from a retired connection is discarded. (verification: Main and renderer — implementation owner)
- AC12 — A selected or recognized command remains a command after a catalog update. If it becomes unavailable, sending it leaves the draft and writes no ordinary chat input. A never-recognized slash path still sends as text. (verification: renderer and Main — implementation owner)
- AC13 — A Skill reply uses ordinary message settlement. If it is truncated while a follow-up is queued, the first reply retains its output-limit error and the follow-up receives a separate reply. (verification: runtime and renderer — implementation owner)

- AC14 — Runtime command discovery and local command dispatch are available from package exports with host-supplied inputs. The packages work independently of Cherry session entities, and Main consumes package declarations for the existing harnesses. (verification: package contract, Main integration, and renderer — implementation owner)

- AC15 — Typing or completing an Antigravity ACP Skill invocation creates one user message and sends its original text once. Reopening preserves the user message and its reply. Advertised controls such as `/compact` retain command routing, and stale selections keep the draft. (verification: Main, renderer and Electron — implementation owner)

- AC16 — Choosing a runtime Skill through Tab, Enter or click inserts a removable Skill token. The draft retains the original invocation, its argument text and the token across remounts. Unclassified commands still complete as text. (verification: renderer and Electron — implementation owner)

- AC17 — Harness-specific Skill markers survive catalog refresh. Exact native command names take precedence over aliases. A selected ZCode Skill submits `/$name` with its arguments, and an advertised Codex Skill still reaches the native typed Skill input after user-message admission. (verification: runtime, Main and renderer — implementation owner)

## Risks

Ordinary run admission and native input recovery currently link to a saved user message. Command execution must preserve reply ownership, cancellation, branch targeting, and recovery without requiring that message. Native transport acceptance can precede placement. Preserve uncertainty and avoid automatically repeating commands when a connection closes mid-dispatch.

Some subcommands are valid only in particular runtime states. Candidate availability describes the supported syntax. Execution still validates the current state.
