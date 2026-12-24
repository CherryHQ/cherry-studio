# Agent Note: Harness resource ownership

Status: implemented

English | [中文](2026-12-23-runtime-harness-leases.zh.md)

## Problem

The placement API exists but desktop and native clients still implement separate resource lifetimes. Codex binds requests to a single host.

## Decision

Adopt the resource lease contract at native ownership boundaries. Preserve direct entry points and default isolation. Keep ACP desktop callbacks and Claude launches isolated. Treat Pi Durable and Cursor SDK access as local objects. Preserve host control of borrowed resources. Offer opt-in Codex sharing within one launch configuration and route by native thread. Keep one reader per transport.

## Alternatives considered

A process cache keyed by executable could mix credentials. A new session abstraction duplicates existing access.

## Consequences

Sharing stays within one trust boundary. Unbound approvals are rejected. Shared Codex close waits for the current turn to settle. Interrupt explicitly to cancel. Desktop defaults stay isolated to separate browser access and host callbacks.

## Verification

- AC1 — The common placement.test.ts covers concurrent release, retry and borrowed objects.
- AC2 — Lifecycle and desktop connection tests exercise native cleanup and placement refusal for ACP, Claude, Pi, Durable and Cursor.
- AC3 — Codex session.test.ts uses identical turn IDs to check event, approval and interrupt routing, cancellation during open and disconnect. A clean installation with Codex CLI 0.179.0 opened three sessions per mode. One shared process and three isolated processes started and all exited.
