---
"@cherrystudio/agent-runtime": minor
"@cherrystudio/agent-runtime-acp": minor
"@cherrystudio/agent-runtime-claude-code": minor
"@cherrystudio/agent-runtime-codex": minor
"@cherrystudio/agent-runtime-cursor": minor
"@cherrystudio/agent-runtime-kiro-acp": minor
---

Add native session fork primitives and declarative fork capability contracts across agent runtime packages:

- `@cherrystudio/agent-runtime`: export `RuntimeForkSupportSchema` / `RuntimeForkCapabilitiesSchema` (and inferred types) from `.` and `./cli`, and add optional `forkCapabilities` to `CliPresetInfo`.
- `@cherrystudio/agent-runtime-acp`: parse `sessionCapabilities.fork` (with opaque `meta`), `additionalDirectories`, and `systemPrompt` from raw `initialize` frames; advertise `clientCapabilities.session.cursors` and track post-assistant forkable `cursor_update` frames; expose capability-gated `session/fork` on both management and live runtime connections; and add generic `AcpHarnessAdapter` fork extension hooks (`supportsTurnFork`, `validateForkRequest`, `resetTurnForkMeta`, `readTurnForkMeta`).
- `@cherrystudio/agent-runtime-claude-code`: declare `forkCapabilities: { fork: 'available', forkTurn: 'available' }` on `claudeCli`.
- `@cherrystudio/agent-runtime-codex`: emit `threadId` and `turnId` on `CodexSessionEvent['finished']`, export `forkCodexThread` (`thread/fork` with `lastTurnId`, `cwd`, `excludeTurns`, and `thread/unarchive` retry), declare `forkCapabilities` on `codexCli`, and report `fork: true` / `forkTurn: true` in session info.
- `@cherrystudio/agent-runtime-cursor`: declare `forkCapabilities: { fork: 'unavailable', forkTurn: 'unavailable' }` on `cursorPreset`.
- `@cherrystudio/agent-runtime-kiro-acp`: implement Kiro v3 `_meta.kiro.messageId` fork capability checks (`supportsTurnFork`, `validateForkRequest`) and capture `user_message_id_assigned` turn metadata for turn-bounded ACP forks.
