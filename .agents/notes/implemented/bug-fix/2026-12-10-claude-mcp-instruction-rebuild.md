# Agent Note: Claude Code rebuilds on MCP handshake changes

Status: implemented

English | [中文](2026-12-10-claude-mcp-instruction-rebuild.zh.md)

## Problem

The Claude Code rebuild signature included runtime MCP instructions. Arriving during a handshake or disappearing on disconnect changed the hash and could retire an otherwise usable subprocess. See #27162.

## Decision

Hash the server definitions as configuration. Capture instructions once for the Claude Code bridge's initialize response and retain their fingerprints with the process, including a parked warm query. Compare the frozen and current fingerprints for each server with instructions available in both snapshots.

## Alternatives considered

- Hashing instruction availability as configuration makes transient server connection state invalidate the runtime.
- Accepting current instructions as the baseline after warm reuse can hide an actual difference between the running process and the server.

## Consequences

Definition edits and changes between two known instruction values still rebuild. First arrival or temporary loss of instructions preserves the process. A bridge initialized without instructions gains them on a subsequent connection that captures them. Other runtime and gateway bridges retain their existing instruction source.

## Verification

- Regression — the signature test reproduces the false rebuild on the baseline and preserves the definition-edit check. Warm-query tests exercise reuse and replacement, and an MCP client verifies initialize replies use the captured text or captured absence. All 333 tests in the four focused suites pass.
