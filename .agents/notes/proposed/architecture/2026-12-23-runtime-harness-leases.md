# Agent Note: Harness resource ownership

Status: proposed

English | [中文](2026-12-23-runtime-harness-leases.zh.md)

## Problem

The placement API exists but desktop and native clients still implement separate resource lifetimes. Codex binds requests to a single host.

## Proposal

Adopt the resource lease contract at native ownership boundaries. Preserve direct entry points and default isolation. Keep ACP desktop callbacks and Claude launches isolated. Treat Pi Durable and Cursor SDK access as local objects. Preserve host control of borrowed resources. Offer opt-in Codex sharing within one launch configuration and route by native thread. Keep one reader per transport.

## Alternatives considered

A process cache keyed by executable could mix credentials. A new session abstraction duplicates existing access.

## Acceptance criteria

- AC1 — Common leases join releases, allow retries and preserve borrowed resources. (verification: unit)
- AC2 — ACP desktop, Claude, Pi RPC, Durable and Cursor retain native shutdown behavior through leases. (verification: focused adapter and host tests)
- AC3 — Shared Codex clients separate thread notifications, approvals and interruption. Closing one leaves its peer alive and disconnect reaches remaining clients. (verification: protocol fixture)

## Risks

A misrouted approval can affect another thread. Reject unbound requests and keep incompatible launches separate. A host must retain access through work.
