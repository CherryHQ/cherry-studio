# Agent Note: Default notebook for Joplin exports

Status: proposed

English | [中文](2026-12-03-joplin-export-notebook.zh.md)

## Problem

Cherry Studio's Joplin settings store the Web Clipper connection and export options, but the shared exporter sends `POST /notes` without a notebook ID. Users who organise notes into multiple notebooks must move exported notes in Joplin. [Issue #11139](https://github.com/CherryHQ/cherry-studio/issues/11139)

## Proposal

Add an optional default notebook under Settings → Data → Joplin. Load notebooks using the configured Clipper URL and token. Use the flat `GET /folders` response with `id`, `title` and `parent_id`, collecting pages while `has_more` is true. Display notebook paths to distinguish names shared across branches and save the selected ID in Preference. Treat a changed Clipper URL as a new destination and ignore late responses from an earlier connection. Confirm the listing contract on a supported Joplin Desktop version during implementation. [Joplin Data API](https://joplinapp.org/help/api/references/rest_api/) · [Joplin folder route](https://github.com/laurent22/joplin/blob/dev/packages/lib/services/rest/routes/folders.ts)

Pass the saved ID as `parent_id` in the existing shared `POST /notes` request for every Joplin export entry point. With no selection, omit the field and let Joplin choose the destination as it does today. Users can clear the selection. A missing or unavailable selected notebook should surface an actionable export error and preserve the selection for the user to change or clear. Use the same connection for destination validation and note creation, and avoid a second creation request to another notebook on failure.

## Alternatives considered

- Prompt at every export. This supports frequent destination changes and adds a step to every export.
- Accept a notebook title as free text. Duplicate names and renames make the destination ambiguous.

## Acceptance criteria

- AC1 — The settings list notebooks beyond the first API page and distinguish same-name notebooks in different branches. Selecting one persists its ID across restart. (verification: renderer | Electron)
- AC2 — Every existing Joplin export entry point creates the note in the selected notebook. Upgraded settings without a selection and an explicitly cleared selection use Joplin's existing default destination. (verification: renderer | Electron)
- AC3 — A failed list request can be retried and does not erase the saved selection. A removed or inaccessible selected notebook produces a recoverable error without creating a note elsewhere. (verification: renderer | Electron)
- AC4 — After changing the Clipper URL, the previous connection's selection and in-flight list results cannot affect the new connection. (verification: renderer)

## Risks

The list and note creation are separate requests, so a folder can disappear between them. Verify the real Clipper error and destination behavior in addition to fixtures. Keep credentials out of diagnostics and verification artifacts.
