# Agent Note: Resolve a Notion data source before exporting

Status: implemented

English | [中文](2026-12-02-notion-export-data-source.zh.md)

## Problem

In #26170, the Notion export check reported a database ID error with the legacy API version. Notion now distinguishes a database from its child data sources. Checking legacy database access does not establish that export can target a specific data source.

## Decision

Keep the saved database ID. Both settings validation and export use the 2025-09-03 API to retrieve its data sources. Export creates the page under the sole data source. A database without exactly one data source receives an explicit error before any page is created.

## Alternatives considered

- Pick the first data source. The settings store a database ID, so a database with multiple sources has no saved selection and the first source may be unintended.
- Replace the database ID setting with a data source ID. Existing single-source configurations would require changes to settings even though the API can resolve the intended target.

## Consequences

Existing single-source database IDs still work. Multi-source databases need an explicit source-selection feature before they can be exported to. The requests follow [Notion's 2025-09-03 upgrade guide](https://developers.notion.com/guides/get-started/upgrade-guide-2025-09-03).

## Verification

- Regression — renderer tests cover settings validation, data source resolution, and page creation using a test client. This does not verify a live Notion workspace.
