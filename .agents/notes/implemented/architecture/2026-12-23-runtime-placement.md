# Agent Note: Runtime resource placement

Status: implemented

English | [中文](2026-12-23-runtime-placement.zh.md)

## Problem

Hosts need to reuse multiplexed backends without sharing a raw stdio reader or taking ownership of a borrowed service.

## Decision

Scope each pool to one configured backend and trust boundary. Resolve auto to the adapter default. Isolated acquisitions create independent resources. Shared acquisitions reuse a routed backend. In-process execution uses a local object. A lease reports placement and ownership. Keep ThreadHandle access independent of resource ownership. Callers retain a lease through dispatched work. Existing direct launch APIs remain available.

## Alternatives considered

A global executable cache could mix credentials. A public connection layer would duplicate runtime access.

## Consequences

Separate pools by tenant. Keep leases through task settlement. Final ACP release waits for admitted prompts, so interrupt a stuck prompt explicitly. Each Pi RPC client retains its exclusive process.

## Verification

- AC1 — `packages/agent-runtime/tests/placement.test.ts` checks concurrent startup, duplicate release, exclusion during shutdown and retries.
- AC2 — The same tests cover independent isolated instances, borrowed host objects and unsupported placements.
- AC3 — `packages/agent-runtime-acp/tests/lifecycle.test.ts` checks child reuse, prompt completion and join retries. `packages/agent-runtime-pi/tests/rpc.test.ts` checks rejection before spawn.
