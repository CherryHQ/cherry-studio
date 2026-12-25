# Agent Note: Browse skills.sh and claude-plugins.dev by repository

Status: implemented

English | [中文](2026-12-18-skills-sh-repositories.zh.md)

## Problem

A popular repository can fill the viewport with repeated cards. Website listings lack the GitHub installation handle required by the [marketplace contract](../../proposed/feature/2026-11-07-skill-marketplace.md).

## Decision

The renderer groups installable results from skills.sh and claude-plugins.dev by registry and repository before display pagination. Opening a group or a single skill without a registry description requests the default branch's descriptors through IPC. Expanding a row reads its description from the same scan and leaves checkbox selections unchanged. Main uses the installer's discovery rules and cleans up its temporary checkout. SWR keys results by registry and repository. Main shares the Git checkout across registries. Only explicit selections from one registry and repository enter each batch.

skills.sh requires a unique descriptor name. claude-plugins.dev identifies each skill by its exact directory and reports a successful installation only after commit. Both registries share a normalizer for display names and optional descriptions. It repairs text containing C1 controls only when the entire Latin-1 byte sequence decodes as valid UTF-8. Identifiers are unchanged.

## Alternatives considered

Eager scans would fetch repositories the user never opens. Grouping by publisher would mix unrelated projects.

## Consequences

Main retains the most recent checkout for exclusive use by one batch within 60 seconds. Batch completion, replacement, expiry cleanup or service destruction releases it. Each skill has independent validation and installation. Missing blobs can still require downloads. Repository counts may grow as pages load.

## Verification

- AC1 — `RegistrySkillsCatalog.test.tsx` covers cross-page grouping, website filtering and singleton details.
- AC2 — Electron showed 7 entries for anthropics/skills before scanning and 20 afterwards. Renderer tests cover scan retries.
- AC3 — Electron showed initial placeholders and multiple selections. `RegistrySkillsCatalog.test.tsx` verifies that a retry submits only failed selections.
- AC4 — `skillRemoteSource.test.ts` uses local Git to verify one explicit fetch and one directory scan across discovery and three installs. Tests also cover expiry and batch cleanup.
- AC5 — `skillRemoteSource.test.ts` covers shared checkout, distinct directories with matching names, mixed-source rejection and reporting. Electron showed 10 Claude catalog entries for anthropics/skills and 20 after scanning.
- AC6 — `skillSearch.catalog.test.ts` covers search and browse decoding, including invalid and mixed input. The wps-office description in Electron matched the repository descriptor.
