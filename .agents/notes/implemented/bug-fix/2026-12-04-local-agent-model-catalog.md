# Agent Note: Local Agent model catalog invalidation

Status: implemented

English | [中文](2026-12-04-local-agent-model-catalog.zh.md)

## Problem

Saving a Local Agent model selection advanced the Agent's update timestamp. The model catalog used that timestamp as part of its cache key, so Settings discarded and fetched the list again when the user picked a model. Selecting the current option also saved it again.

## Decision

The Agent binding owns the selected model. The catalog cache depends on the connected provider's identity and revision and the launch inputs used for the query. The main process projects the provider revision, including updates to saved credentials that the renderer cannot read. The model rows skip the selection callback for the current option. The main process returns the existing Agent when a validated selection matches the saved binding.

## Alternatives considered

- Use only the visible launch parameters. A change to a protected credential could keep the same cache key.
- Skip saving repeated choices only in the renderer. Other callers could still write the same selection.

## Consequences

An existing connection keeps its catalog during a model switch. Changing the connection or requesting a manual sync can still load a fresh list.

## Verification

- Regression — The renderer settings test verifies the same model row stays mounted, the catalog is requested once, and the repeated click sends no save request.
- Regression — The catalog hook tests cover connection revision changes. The main-process selection tests verify repeated explicit and native-default selections leave the stored Agent timestamp unchanged.
