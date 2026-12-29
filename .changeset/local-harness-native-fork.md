---
"@cherrystudio/agent-runtime-acp": minor
"@cherrystudio/agent-runtime-codex": minor
"@cherrystudio/agent-runtime-kiro-acp": minor
---

Add native session fork primitives across ACP, Codex, and Kiro runtimes:

- `@cherrystudio/agent-runtime-acp`: parse `sessionCapabilities.fork` (with opaque `meta`), `additionalDirectories`, and `systemPrompt` from raw `initialize` frames; advertise `clientCapabilities.session.cursors` and track post-assistant forkable `cursor_update` frames; expose capability-gated `session/fork` on both management and live runtime connections; and add generic `AcpHarnessAdapter` fork extension hooks (`supportsTurnFork`, `validateForkRequest`, `resetTurnForkMeta`, `readTurnForkMeta`).
- `@cherrystudio/agent-runtime-codex`: emit `threadId` and `turnId` on `CodexSessionEvent['finished']`, export `forkCodexThread` (`thread/fork` with `lastTurnId`, `cwd`, `excludeTurns`, and `thread/unarchive` retry), and report `fork: true` / `forkTurn: true` in session info.
- `@cherrystudio/agent-runtime-kiro-acp`: implement Kiro v3 `_meta.kiro.messageId` fork capability checks (`supportsTurnFork`, `validateForkRequest`) and capture `user_message_id_assigned` turn metadata for turn-bounded ACP forks.
