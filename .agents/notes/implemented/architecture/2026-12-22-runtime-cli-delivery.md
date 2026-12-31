# Agent Note: Host-installed Claude Code and native Pi RPC

Status: implemented

English | [中文](2026-12-22-runtime-cli-delivery.zh.md)

## Problem

A clean installation of the 0.1.0 Claude adapter brings a 314 MiB macOS arm64 executable even when the host supplies its own. The Pi ACP bridge starts Pi in RPC mode but stores MCP configuration without forwarding it. A knowledge base exposed by an HTTP MCP server is then inaccessible.

## Decision

The Claude adapter bundles the patched SDK JavaScript and retains its upstream notice. The host supplies the executable and owns installation. Archive reads and model probes use the same SDK revision.

The MIT package `@cherrystudio/agent-runtime-pi` starts one installed Pi CLI per handle. It correlates JSONL responses and separates prompt acceptance from settlement. Its extension uses the MCP client to discover HTTP tools with per-server headers before returning a handle. The existing ACP adapter remains available. Adoption by external hosts and switching existing desktop sessions are separate migrations.

A process-level client exposes all 33 Pi 1.7.0 commands. Session navigation belongs to that client so switching sessions never changes the identity of a live thread handle. Bash execution, Bash cancellation and HTML export require explicit host calls. Text and image prompts do not select those operations.

The common stdio entry owns local Node launch, process tree termination and exit waiting. ACP, Codex, Pi and CLI login use this entry. Claude uses its raw child API so the SDK and desktop host can track exit and diagnostics. Host launch overrides remain available.

Pi accepts the official RpcCommand object directly and derives response data from RpcResponse. The transport assigns the correlation ID and forwards all other fields. The declaration build drops unrelated provider JSON catalogs. Pi 1.7.0 starts its own Node process inside RpcClient, so the adapter retains a transport that accepts a host launcher.

## Alternatives considered

Removing all optional dependencies affects unrelated native packages. An SDK peer alone transfers the installation problem to consumers. Upgrading pi-acp to 0.0.36 still leaves MCP disconnected. Replacing Pi with an embedded agent would lose the host's CLI installation.

## Consequences

Hosts supply executables and preserve the packaged worker and extension files. Pi's built-in MCP registration connects in the background and allows file settings to override a registration. The session extension instead waits for discovery and rejects failed startup. It adds a client dependency. The CLI process retains the server configuration across session changes. Hosts must start a separate process for a different set of servers. Session listing and deletion remain host responsibilities.

## Verification

- AC1 — Install the packed adapters in an isolated host and run `pnpm --filter host deploy --prod deployed`. The deployed host has no Claude platform packages, reads a JSONL archive and probes a host-installed Claude CLI.
- AC2 — `packages/agent-runtime-pi/tests/rpc.test.ts` checks acceptance, retry, abort, failure and disconnect before and after acknowledgement. The session test exercises live turns against a Pi subprocess.
- AC3 — `packages/agent-runtime-pi/tests/session.test.ts` runs Pi against a local model fixture and an HTTP knowledge tool, verifies the result and rejects invalid headers. Release joins the process.
- AC4 — The isolated deployment loads both Pi entry points without pi-acp. The same HTTP fixture passes with the deployed adapter and unpatched Pi 1.7.0. The ACP package builds and its tests pass.
- AC5 — The typecheck compares the native test coverage with Pi's command union. The native test records all 33 commands, checks image delivery, queue control, model selection, compaction, session recovery and explicit Bash cancellation, and reads the exported conversation. Ordinary thread input sends no Bash or export request.
- AC6 — Install the five packed packages outside the workspace. A strict TypeScript consumer resolves the RPC declarations without the Pi SDK. Start Pi and probe Claude with no injected process callbacks. Connect ACP and Codex to local fixture processes. Verify missing executables, concurrent shutdown and forced exit in the common launcher tests.
