# Agent Note: Agent clients and plugin boundaries

Status: proposed

English | [中文](2026-12-17-agent-plugin-client.zh.md)

## Problem

The PR review drawer mixes session access, directory selection, progress listeners and React rendering. A second page would have to reproduce the orchestration. An observer needs to follow a running session without opening a chat or keeping its view alive.

## Proposal

Apply the [module boundaries](2026-12-02-plugin-module-boundaries.md) to trusted pages. The Agent domain owns session creation, turns and stream observation. Reuse the host's session runtime, including approval and cancellation. Disposing an observer detaches only that observer. Bind page context to one submission and keep it separate from workspace prompt hooks. Offer a complete AgentChatSlot and a session-bound AgentConversation. A custom page may consume the client without rendering either. External guests require a separately authorized transport.

Keep shared values in protocol and UI composition in the renderer. Workspace owns environment operations and progress. UI owns directory selection and navigation. Git owns worktree options and tree snapshots, GitHub owns PR refs and workflow. Keep one Git implementation. Reuse host diff rendering for custom panels. Enforce imports and contract ownership with lint and boundary tests.

Preserve user checkout locations and legacy release paths. Give each trusted plugin its designated asset directory without exposing the application home. Full login shell environments remain trusted-only pending a brokered execution contract.

## Alternatives considered

A drawer-only API prevents custom views. A second runtime per observer duplicates work. Exposing host services ties plugins to private state and IPC.

## Acceptance criteria

- AC1 — A client observes a session without a mounted chat, detaches independently and can submit a turn with page context (verification: focused client tests, owner: Agent)
- AC2 — The PR page uses shared session and workspace contracts and retains its own workflow (verification: plugin and renderer tests, owner: renderer)
- AC3 — Forbidden imports and duplicate host contracts fail checks while plugin-owned extensions pass (verification: lint fixtures, owner: tooling)
- AC4 — Managed repositories and worktrees retain their locations and custom changes panels reuse host diff rendering (verification: path and panel tests, owner: plugins)

## Risks

Changing session while observing can leak events between pages. User checkouts must survive Clear Data. A direct renderer client cannot authorize third-party processes.
