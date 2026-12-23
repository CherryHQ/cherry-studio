# Agent Note: Runtime resource placement

Status: proposed

English | [中文](2026-12-23-runtime-placement.zh.md)

## Problem

Hosts need to reuse multiplexed backends without sharing a raw stdio reader or taking ownership of a borrowed service.

## Proposal

Scope each pool to one configured backend and trust boundary. Resolve auto to the adapter default. Isolated acquisitions create independent resources. Shared acquisitions reuse a routed backend. In-process execution uses a local object. A lease reports placement and ownership. Keep ThreadHandle access independent of resource ownership. Callers retain a lease through dispatched work. Existing direct launch APIs remain available.

## Alternatives considered

A global executable cache could mix credentials. A public connection layer would duplicate runtime access.

## Acceptance criteria

- AC1 — Concurrent shared callers join startup and only the final release closes an owned backend. Failed startup and failed close can retry. (verification: unit tests)
- AC2 — Borrowed resources survive release. Isolated resources are independent and in-process resources need no CLI. Unsupported choices fail before launch. (verification: unit tests)
- AC3 — ACP shares one routed runtime within a pool. Pi RPC defaults to isolated execution and rejects shared execution. (verification: adapter tests)

## Risks

Sharing across different host callbacks or credentials can misroute data. Keep pools separate and expose only supported placements. A caller that releases its last lease during work can end that work.
