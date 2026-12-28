# Agent Note: Resolve generated plugin examples through their local schemas

Status: implemented

English | [中文](2026-12-28-plugin-schema-declarations.zh.md)

## Problem

Generated official plugin examples declare the upstream Agent Plugins schema. That schema accepts Cherry extension fields without checking their types. The generated composed schema rejects its own absolute identifier in a manifest because it inherits the upstream `$schema` constant.

## Decision

Generated official and community examples declare the adjacent composed schema through a relative root `$schema`. The generated schemas and offline manifest parser recognize the upstream identifier and the matching channel’s composed identifier and exact relative example path. Each channel rejects the other channel’s declaration. The pinned upstream schema stays unchanged. All other upstream and Cherry validation continues to apply, including channel identity checks.

This replaces the explicit editor association step in the [plugin distribution decision](../architecture/2026-12-18-official-plugin-distribution-and-server.md). Runtime validation still resolves no schema URLs and validates the root and extension separately offline.

## Alternatives considered

Requiring editor mappings leaves the generated examples incomplete. Using only the public composed identifier makes local examples depend on schema publication and network access. Accepting arbitrary declarations weakens the known-contract boundary.

## Consequences

Keep generated examples beside their schema directory when editing them. Copying an example elsewhere requires updating its editor association. Packaging and host validation recognize the declaration without opening its path. Published schema snapshots remain immutable and changed published bytes require a new version.

## Verification

- Regression — Resolve both official examples and the community example from their declared relative paths, validate them with the generated schema and the offline parser, and reject a numeric `engines.sdk`.
- Compatibility — Accept the known absolute and upstream declarations, reject unknown schema declarations, and preserve upstream name, version, duplicate-key, package and channel constraints.
- Reproducibility — Generate the five official artifacts twice and compare their bytes, then validate both examples through the CLI.
