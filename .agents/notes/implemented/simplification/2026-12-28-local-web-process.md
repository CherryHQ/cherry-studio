# Agent Note: Local Web service processes

Status: implemented

English | [中文](2026-12-28-local-web-process.zh.md)

## Problem

CodeBuddy, local Agent Web UIs, Hermes Dashboard, DeepSeek Harness and OpenClaw all used `ProcessManager.spawn()`. Each service also tracked a child, waited for a usable page and cleaned up failed starts. Three allocated a loopback port the same way. The ownership checks diverged when a stop races a pending probe or only a child’s close event arrives.

A user may already have CodeBuddy or OpenClaw running. Finding its URL gives Cherry permission to open the page. Only a child that Cherry spawned can be stopped by Cherry.

## Decision

Each lifecycle service keeps one `LocalWebProcess` per managed process ID. Each local Agent preset has its own instance. The instances share launch serialization, cancellation, spawning through `ProcessManager`, the readiness deadline, process events and stop cleanup.

Services decide whether to reuse an endpoint and what proves readiness. They retain the launch environment, authentication, cache updates, failure messages, configuration rollback and [model credential lifetimes](../architecture/2026-11-27-local-agent-launch-model-binding.md). OpenClaw keeps its session leases, force-stop policy and port checks. A crash follows the existing service’s exit policy. There is no automatic restart.

## Alternatives considered

Keeping independent launchers makes protocol differences easy to see but duplicates cancellation and cleanup. Moving discovery and health checks into `ProcessManager` would couple all managed processes to HTTP and could confuse a reachable port with an owned child.

## Consequences

`ProcessManager` remains the only process registry. Stopping cancels earlier queued and active starts. Failed readiness triggers cleanup only for the child from that launch. The handle reports spawn failure, exit or a lone `close` event. Late events from a retired child cannot update its replacement.

## Verification

- AC1 — `LocalAgentWebUiService.test.ts` and `CodeBuddyWebUiService.test.ts` verify cancellation of queued starts and independent port release across presets.
- AC2 — The five service suites exercise page authentication, a split Kimi token, Hermes home matching, DeepSeek token exchange and OpenClaw cold start.
- AC3 — `HermesDashboardService.test.ts` and `OpenClawService.test.ts` cover retry after spawn failure, preflight and probe cancellation, a single termination on delayed exit and rejection of a late success after close.
- AC4 — `CodeBuddyWebUiService.test.ts`, `OpenClawService.test.ts` and `LocalAgentInstallService.test.ts` cover external reuse, stop ownership and port checks during uninstall. Service tests exercise status and diagnostics on unexpected exits.
