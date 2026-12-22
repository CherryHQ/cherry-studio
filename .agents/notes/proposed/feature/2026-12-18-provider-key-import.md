# Agent Note: Append API keys to one provider in bulk

Status: proposed

English | [中文](2026-12-18-provider-key-import.zh.md)

## Problem

The [key drawer](../../../../src/renderer/pages/settings/ProviderSettings/ConnectionSettings/ProviderApiKeyListDrawer.tsx) adds one entry at a time. The [inline editor](../../../../src/renderer/pages/settings/ProviderSettings/hooks/providerSetting/useProviderApiKey.ts) can parse multiple values, but it edits the enabled set. A user adding a list needs to know which entries are new without replacing existing keys, changing their labels or reactivating disabled ones.

## Proposal

Offer **Import keys** in the drawer, including when the list is empty. Keep single-key editing and inline input unchanged. Do not change key rotation, model retry policy or other provider settings.

Use the same eligibility rule in the renderer and main process. Require an existing, editable, unmanaged provider whose effective `authType === 'api-key'` and whose `authMethods` is absent or includes `'api-key'`. An absent list uses the [provider capability](../../../../src/shared/utils/provider.ts) default; an explicitly empty list is ineligible. A multi-method provider qualifies only while standard key authentication is active. Exclude login-only, OAuth, external CLI, IAM and `'api-key-aws'` modes. Drawer visibility, provider enablement and having saved keys are not eligibility checks. Re-evaluate the current configuration at confirmation inside the write transaction.

### Review before saving

Name the destination provider. Accept an explicit paste or a user-selected UTF-8 `.txt` file, one key per line. Follow the [masking policy](../../implemented/bug-fix/2026-12-15-provider-api-key-masking.md) from the first input. Never read the clipboard automatically, upload the file or test keys against a provider.

Reject the entire input above 1 MiB of UTF-8 data or 1,000 nonblank lines. Check file size before reading and reject malformed UTF-8. Accept an initial BOM and LF, CRLF or CR line endings. Trim each line, discard blanks and preserve case. For bulk input only, accept 8–4,096 characters: ASCII letters, digits, `.`, `_`, `~`, `+`, `/` or `-`, with up to three trailing `=` characters included in the limit. Require at least one letter or digit. Do not split comma-separated lines or extract tokens from URLs, headers or assignments.

Classify each nonblank line once: invalid format first, then a repeat of an earlier valid line, then a match against this provider's saved keys (including disabled ones), otherwise new. Compare trimmed values exactly. Show counts for all four groups and at most the first five invalid line numbers, counted from one in the original input. Never echo a value. Confirm only the new entries in first-seen order. Show their count and an **Enable new keys** option, on by default like single-key addition. Block confirmation until the saved list is available, while reading a file or saving, and when there is nothing to add. Editing the input invalidates the previous preview.

### Append without replacing

Send only the reviewed new values and the enable choice to a dedicated, provider-scoped DataApi mutation. The main process must independently enforce the format, count and byte limits, measuring the submitted values joined by LF. Reject a malformed request as a whole. In one synchronous [write transaction](../../../../docs/dev/references/data/database-patterns.md#write-serialization-dbservicewithwritetx), recheck provider eligibility and read the current list. Append each still-missing value once with a fresh ID. Preserve every existing entry, its position and its metadata. Never submit a replacement list from the renderer.

Return only added and skipped counts for the submitted candidates. Refresh the provider's key list after saving. A key skipped in preview must not be restored if another window deletes it. A concurrent addition counts as skipped. A failed transaction commits nothing. Do not automatically retry this mutation, even on an IPC timeout. If the reply is lost, report an unknown outcome and offer a refresh before another explicit import.

Keep the draft local to the active drawer. Discard it on cancel, close, provider switch or save completion. Invalidate late file reads and ignore results from an earlier drawer session. A submitted write stays bound to the original provider. Exclude the import body from DataApi diagnostic capture and use fixed error categories. Keep values, file contents, names and paths out of notifications, logs, telemetry and preferences, including validation failures.

## Alternatives considered

Calling the single-key mutation in a loop permits partial saves and repeated refreshes. Replacing the list from a preview can undo changes in another window. A separate append operation leaves both existing editing paths intact.

## Acceptance criteria

- AC1 — An eligible provider with zero or more keys offers a keyboard-accessible import action. Opening it, previewing input or cancelling sends no provider request and saves nothing. (verification: renderer and Electron)
- AC2 — Equivalent pasted and file input produces the same counts across supported line endings and a leading BOM. Exactly 1 MiB and 1,000 nonblank lines are within bounds; exceeding either limit or reading invalid UTF-8 clears any previous selection and blocks submission. (verification: unit and renderer)
- AC3 — With one saved disabled key, enter that key, a new key twice, a blank line, an invalid line and a case variant of the new key. The preview shows two new, one saved, one repeat and one invalid at line five. All-invalid or all-known input cannot be confirmed. (verification: unit and renderer)
- AC4 — A single confirmation appends the two new entries in order. Both enable choices affect only new entries. Repeating the import adds nothing; old IDs, labels, order and enabled states are unchanged. (verification: main-process database tests)
- AC5 — Between preview and confirmation, add one candidate and delete a previously matched entry elsewhere. The import appends only the remaining candidate, reports one addition and one skip, and does not restore the deletion. (verification: main-process database tests and renderer)
- AC6 — For the same editable, unmanaged dual-mode provider, standard key mode permits import and OAuth mode rejects it. Switching modes after preview, direct requests for missing, managed or incompatible providers, invalid bodies and simulated write failures leave storage unchanged. An uncertain response never causes an automatic resubmission. (verification: DataApi, database and renderer tests)
- AC7 — Switching providers or closing the drawer during a file read or save cannot populate a new session, save to another provider or show stale success. Double confirmation starts at most one write. (verification: renderer tests)
- AC8 — With synthetic markers and diagnostic capture enabled, the input stays masked. No values or file details appear in the preview, errors, mutation responses, diagnostics, telemetry or preferences on success or failure. (verification: renderer, main-process tests and Electron)

## Risks

Format checks cannot prove that a key works. Describe them as local checks and keep the single-key editor available for other formats. Masking limits accidental disclosure, not access to renderer memory or the original clipboard or file. Use only synthetic data in tests and review evidence.
