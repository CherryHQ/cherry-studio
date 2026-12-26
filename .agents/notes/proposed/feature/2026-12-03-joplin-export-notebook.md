# Agent Note: Default notebook for Joplin exports

Status: proposed

English | [中文](2026-12-03-joplin-export-notebook.zh.md)

## Problem

Cherry Studio's Joplin settings store the Web Clipper connection and export options, but the shared exporter sends `POST /notes` without a notebook ID. Users who organise notes into multiple notebooks must move exported notes in Joplin. [Issue #11139](https://github.com/CherryHQ/cherry-studio/issues/11139)

## Proposal

Add an optional default notebook under Settings → Data → Joplin. Load notebooks using the configured Clipper URL and token. Use the flat `GET /folders` response with `id`, `title` and `parent_id`, collecting pages while `has_more` is true. Display notebook paths to distinguish names shared across branches. When full paths collide, visibly append each notebook's full ID to its list option and selected label, so the distinction remains stable after refresh or reordering. Save the selected ID in Preference. Treat a changed Clipper URL as a new destination and ignore late responses from an earlier connection. Confirm the listing contract on a supported Joplin Desktop version during implementation. [Joplin Data API](https://joplinapp.org/help/api/references/rest_api/) · [Joplin folder route](https://github.com/laurent22/joplin/blob/dev/packages/lib/services/rest/routes/folders.ts)

Pass the saved ID as `parent_id` in the existing shared `POST /notes` request for every Joplin export entry point. With no selection, omit the field and let Joplin choose the destination as it does today. Users can clear the selection. Before sending `POST /notes`, validate the selected notebook using the same connection. If validation finds the notebook missing or unavailable, or validation fails, stop without sending the creation request, surface an actionable export error, and preserve the selection for the user to change or clear. Avoid a second creation request to another notebook on failure. This preflight check does not make validation and creation atomic.

## Alternatives considered

- Prompt at every export. This supports frequent destination changes and adds a step to every export.
- Accept a notebook title as free text. Duplicate names and renames make the destination ambiguous.

## Acceptance criteria

- AC1 — The settings list notebooks beyond the first API page and distinguish same-name notebooks in different branches, including identical full paths such as two `Work/Inbox` destinations. Colliding list options and the selected label visibly include the full notebook ID and remain distinct after refresh or reordering. Selecting one persists its ID across restart. (verification: renderer | Electron)
- AC2 — While the selected notebook remains available, every existing Joplin export entry point creates the note in it. Upgraded settings without a selection and an explicitly cleared selection use Joplin's existing default destination. (verification: renderer | Electron)
- AC3 — A failed list request can be retried and does not erase the saved selection. If destination validation finds the selected notebook removed or inaccessible, or validation fails, export produces a recoverable error, preserves the selection, and sends no `POST /notes` request. The guarantee ends when preflight validation succeeds; deletion before creation remains the race described below. (verification: renderer | Electron)
- AC4 — After changing the Clipper URL, the previous connection's selection and in-flight list results cannot affect the new connection. (verification: renderer)

## Risks

Destination validation and note creation are separate requests, so a notebook can disappear after validation succeeds and before `POST /notes`. Joplin `v3.8.5` source forwards a supplied `parent_id`, and its share-permission check permits a missing parent, so a stale ID may be accepted rather than rejected. This Spec does not guarantee rejection or the absence of a persisted note in that window. The actual Clipper response and persisted-note state remain unverified in a running Desktop build; record both, with the tested version, during implementation rather than assuming an error or safe destination. [Joplin note route](https://github.com/laurent22/joplin/blob/1b81da43a185394c460a20d4f4f4867fe73cd572/packages/lib/services/rest/routes/notes.ts#L164-L170) · [Joplin missing-parent check](https://github.com/laurent22/joplin/blob/1b81da43a185394c460a20d4f4f4867fe73cd572/packages/lib/models/utils/readOnly.ts#L51-L64)

Joplin permits duplicate notebook titles, so full paths alone need not be unique. The visible ID disambiguation must cover these collisions. [Joplin folder save](https://github.com/laurent22/joplin/blob/1b81da43a185394c460a20d4f4f4867fe73cd572/packages/lib/models/Folder.ts#L1148-L1183)

Keep credentials out of diagnostics and verification artifacts.
