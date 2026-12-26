# Agent Note: Deliver Local Agent attachments by absolute path with native media dual-send

Status: implemented

English | [中文](2026-12-08-local-agent-attachment-paths.zh.md)

## Problem

Previously, Cherry Studio serialized non-media ACP attachments as `resource_link` or `embeddedContext` (`resource.text` / `resource.blob`), omitted the disk path when sending native images or audio to Local Agents, and blocked attaching images or audio in `AgentComposer.tsx` whenever ACP reported `images: false` or `audio: false`. Real ACP harnesses behave inconsistently across these mechanisms: `qwen-code` rejects `resource_link` in protocol validation, `kimi`, Factory Droid, OpenClaw, and OMP advertise `embeddedContext: true` while silently dropping binary `resource.blob` parts, `auggie` reads `file://` links as UTF-8 text (corrupting binary files), and harnesses such as `antigravity-acp` advertise `audio: false` yet read and listen to audio files when given a path.

## Decision

Unify ACP, Codex, and Cursor attachment assembly in `src/main/ai/runtime/localContent.ts` (`buildLocalPromptContent`, wrapped by `src/main/ai/runtime/acp/acpContent.ts`) and align `src/main/ai/runtime/claudeCode/ClaudeSdkConnection.ts`. Every readable local file attachment is emitted in `Attached files (read them with your tools using these absolute paths):` with its original filename and absolute path. When the runtime supports native `image` (or `audio` on ACP) and the file can be materialized, Cherry dual-sends the native media block (with `uri: file:///...` for ACP images) alongside the path; unsupported modalities or unreadable raster images degrade to their local path instead of failing, while missing files and unsupported inline-only `data:` media without a disk path still fail before prompting. Remove unused `encodeAcpAttachment` (`packages/agent-runtime-acp/src/prompt.ts`) and `supportsAudioInput` (`src/shared/data/presets/localAgents.ts`), and relax `AgentComposer.tsx` so Local Agents can always attach images and audio regardless of reported ACP capabilities.

## Alternatives considered

- Relying on ACP `resource_link` or `embeddedContext` (`resource` text/blob): rejected because real harnesses reject `resource_link` (`qwen-code`), silently drop binary `resource.blob` (`kimi`, Factory, OpenClaw, OMP), or corrupt binaries via UTF-8 reads (`auggie`), and omitting disk paths prevents tools from operating on the original file.
- Copying attachments into the project workspace (`.git/info/exclude` materialization): deferred to keep this change focused on the transport contract without mutating user git repositories.
- Keeping renderer image/audio gating in `AgentComposer.tsx` tied to advertised `promptCapabilities`: rejected because harnesses frequently under-report capabilities (for example, `antigravity-acp` advertises `audio: false` yet transcribes audio via `read_file`) and because path degradation handles unsupported modalities safely.

## Consequences

All Local Agent protocols share one attachment delivery contract; agents always receive the exact disk path for tools and scripts while still getting native vision or audio blocks when supported. Inline-only `data:` images or audio without a backing file still fail when the runtime does not support that modality. Low-level `acp.submit` support for native blocks in `@cherrystudio/agent-runtime-acp` remains intact.

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/__tests__/localContent.test.ts src/main/ai/runtime/__tests__/agentUserContent.test.ts src/main/ai/runtime/__tests__/connections.test.ts src/main/ai/runtime/cursor/__tests__/CursorConnection.test.ts src/main/ai/runtime/claudeCode/__tests__/desktopRuntime.integration.test.ts`: covers unified path delivery, native image/audio dual-send, path degradation for unsupported or corrupt media, missing/inline-only errors, and Claude SDK image+path delivery.
- Regression — `pnpm test:renderer src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` and `pnpm exec vitest run src/shared/ai/__tests__/acpBoundary.test.ts`: covers Local Agent composer image/audio attachment when ACP advertises `images: false, audio: false` and `PROTOCOL_CAPABILITIES` schema validation.
- Regression — `pnpm test:agent-runtime-acp packages/agent-runtime-acp/tests/runtime.test.ts packages/agent-runtime-acp/tests/lifecycle.test.ts`: verifies `@cherrystudio/agent-runtime-acp` builds and passes after removing `encodeAcpAttachment`.
- Regression — live macOS probes against 7 installed CLIs (`agy` 1.5.26, `codex` 0.174.0, `kimi` 2.9.0, `mcode` 0.8.4, `qwen` 0.29.5, `grok` 2.0.9, `opencode` 2.4.5): verified PNG vision, text token, valid `pdf-lib` PDF read/byte count, and spoken WAV audio delivery (including `agy` reading audio via path degradation and `qwen` handling native audio + path without protocol error).
