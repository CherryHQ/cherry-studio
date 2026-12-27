# Agent Note: Local Web service processes

Status: proposed

English | [中文](2026-12-28-local-web-process.zh.md)

## Problem

CodeBuddy, local Agent Web UIs, Hermes Dashboard, DeepSeek Harness and OpenClaw all use `ProcessManager.spawn()`. Each service also tracks a child, waits for a usable page and cleans up failed starts. Three allocate a loopback port the same way. The ownership checks diverge when a stop races a pending probe or only a child’s close event arrives.

A user may already have CodeBuddy or OpenClaw running. Finding its URL gives Cherry permission to open the page. Only a child that Cherry spawned can be stopped by Cherry.

## Proposal

Give each managed process ID one `LocalWebProcess` inside its existing lifecycle service. Each local Agent preset has its own instance. Share launch serialization, cancellation, spawning through `ProcessManager`, the readiness deadline, process events and stop cleanup. Keep the existing process registry and shutdown safety net.

Services decide whether to reuse an endpoint and what proves readiness. They retain the launch environment, authentication, cache updates, failure messages, configuration rollback and [model credential lifetimes](../../implemented/architecture/2026-11-27-local-agent-launch-model-binding.md). OpenClaw keeps its session leases, force-stop policy and port checks. A crash follows the existing service’s exit policy. There is no automatic restart.

## Alternatives considered

Keeping independent launchers makes protocol differences easy to see but duplicates cancellation and cleanup. Moving discovery and health checks into `ProcessManager` would couple all managed processes to HTTP and could confuse a reachable port with an owned child.

## Acceptance criteria

- AC1 — Concurrent requests cannot launch duplicate children for one ID. A stop cancels earlier queued and in-flight starts. Independent presets can run together. (verification: main-process lifecycle and Web UI tests)
- AC2 — Each service reports readiness only after its protocol check. Preserve authenticated pages, Kimi’s complete token, Hermes home matching, DeepSeek’s URL and token exchange, and OpenClaw’s longer cold start. (verification: all five service suites)
- AC3 — A timeout, child failure or cancellation ends readiness work and cleans up the owned launch. Late events cannot replace the current status or release another launch’s credentials. A failed stop cannot admit a duplicate child. (verification: process and service tests)
- AC4 — External CodeBuddy and OpenClaw endpoints survive stop and shutdown. OpenClaw still checks port availability for uninstall. Unexpected exits keep each service’s status and diagnostic behavior without spawning a replacement. (verification: service and installation tests)

## Risks

A shared probe could accidentally accept another application on the same port. A delayed exit can overlap a new request. Tests must distinguish endpoint identity from child identity and exercise cancellation while the probe is pending.
