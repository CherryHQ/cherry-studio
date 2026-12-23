# Agent Note: Host-installed Claude Code and native Pi RPC

Status: proposed

English | [中文](2026-12-22-runtime-cli-delivery.zh.md)

## Problem

A clean installation of the 0.1.0 Claude adapter brings a 314 MiB macOS arm64 executable even when the host supplies its own. The Pi ACP bridge starts Pi in RPC mode but stores MCP configuration without forwarding it. A knowledge base exposed by an HTTP MCP server is then inaccessible.

## Proposal

Ship the patched Claude SDK JavaScript with the adapter and preserve the upstream notice. The host supplies the executable and owns installation. Keep archive reads and model probes on the same SDK revision.

Offer a separate MIT package for installed Pi CLIs. Speak Pi JSONL directly, correlate responses and distinguish prompt acceptance from settlement. Use a Pi extension for HTTP MCP tools, including server-specific headers. Keep configuration session-local and surface discovery failures. Preserve the existing ACP adapter for compatibility. Adoption by external hosts and switching existing desktop sessions are separate migrations.

A process-level client exposes all 33 Pi 1.7.0 commands. Session navigation belongs to that client so switching sessions never changes the identity of a live thread handle. Bash execution, Bash cancellation and HTML export require explicit host calls. Text and image prompts do not select those operations.

Publish a default Node launcher in the common stdio entry. Hosts can still inject their own process implementation. Share the launch mechanics with ACP, Codex, Claude and login flows while retaining SDK-specific shutdown. Derive Pi commands and results from the official SDK at build time.

## Alternatives considered

Removing all optional dependencies affects unrelated native packages. An SDK peer alone transfers the installation problem to consumers. Upgrading pi-acp to 0.0.36 still leaves MCP disconnected. Replacing Pi with an embedded agent would lose the host's CLI installation.

## Acceptance criteria

- AC1 — A clean install of the Claude tarball imports the adapter and archive code without installing a Claude platform package. A host-selected executable still runs. (verification: packaged artifact)
- AC2 — A host starts Pi directly in RPC mode without pi-acp. Prompt acceptance, streamed events, cancellation, errors and process exit have distinct observable outcomes. (verification: unit)
- AC3 — A Pi session discovers and calls an HTTP MCP tool with configured headers. An unavailable server reports failure and session cleanup closes resources. (verification: unit)
- AC4 — A clean installation of the MIT Pi tarball resolves its runtime and extension without pi-acp or a workspace. Existing ACP consumers still build. (verification: packaged artifact)
- AC5 — The client covers all 33 native RPC commands, including images, steering, history, models, compaction and explicit shell and export calls. Command coverage follows the upstream union and native tests exercise the wire protocol. (verification: unit)
- AC6 — External Node clients can launch an installed Pi without a spawn callback. Local runtimes reuse the shared process primitives, injected launchers still work and public declarations resolve without installing the Pi SDK. (verification: packaged artifact)

## Risks

SDK bundling can break relative worker URLs or retain imports of development dependencies. Test tarballs outside the workspace. Pi versions differ in their terminal events. Never infer success from an acknowledgement or a closed pipe. Tool names from different servers can collide and headers must stay out of CLI arguments.
