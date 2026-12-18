# Agent Note: Browse skills.sh by repository

Status: implemented

English | [中文](2026-12-18-skills-sh-repositories.zh.md)

## Problem

A popular repository can fill the viewport with repeated cards. Website listings lack the GitHub installation handle required by the [marketplace contract](../../proposed/feature/2026-11-07-skill-marketplace.md).

## Decision

The renderer groups installable skills.sh results before display pagination. Opening a group requests the default branch's descriptors through IPC. Main uses the installer's discovery rules and cleans up its temporary checkout. SWR shares results by repository. Only explicit selections enter the existing installer.

## Alternatives considered

Eager scans would fetch repositories the user never opens. Grouping by publisher would mix unrelated projects.

## Consequences

Main retains the most recent checkout for exclusive use by one batch within 60 seconds. Batch completion, replacement, expiry cleanup or service destruction releases it. Each skill has independent validation and installation. Missing blobs can still require downloads. Repository counts may grow as pages load.

## Verification

- AC1 — `RegistrySkillsCatalog.test.tsx` covers cross-page grouping, website filtering and singleton details.
- AC2 — Electron showed 7 entries for anthropics/skills before scanning and 20 afterwards. Renderer tests cover scan retries.
- AC3 — Electron showed initial placeholders and multiple selections. `RegistrySkillsCatalog.test.tsx` verifies that a retry submits only failed selections.
- AC4 — `skillRemoteSource.test.ts` uses local Git to verify one explicit fetch and one directory scan across discovery and three installs. Tests also cover expiry and batch cleanup.
