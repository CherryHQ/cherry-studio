# Agent Note: Heal DeepSeek Harness credentials for DSH 0.1.1

Status: implemented

English | [中文](2026-12-16-dsh-credentials-healing.zh.md)

## Problem

DSH 0.1.1's credentials parser (`@deepseek-ai/dsh-credentials-local`) accepts only `version` / `refs` / `records` as top-level keys in `~/.dsh/.credentials.yaml` and rejects anything else with `unknown top-level key`. Older Cherry builds wrote the managed `CHERRY_STUDIO_CODEMATE_*_API_KEY` at the top level, so every launch after DSH migrated the file to `version: 1` + `refs:` crashed on startup (CherryHQ/cherry-studio#19267). Gateway-mode launches never touched the file at all, so stale pollution persisted there forever.

## Decision

`renderCredentials` repairs a `version: 1` document before writing: it resets a scalar `refs` to a mapping but never discards a sequence or other collection, drops every stale managed top-level key (unless an alias still references an anchor on the entry, its key, or anything nested in its value), and nests any other valid non-empty top-level string under `refs:`. A usable nested string wins on conflict (mirroring DSH's own flat migration), a null or empty nested entry yields to the saved top-level value, and a non-string nested entry keeps both entries; an anchored top-level entry still referenced by an alias is likewise left in place so serialization cannot break. Only missing files start the versioned layout; existing empty or comments-only files stay flat for DSH 0.1.0. A new `healDeepSeekHarnessCredentials` export performs the same repair without writing a secret; gateway selection heals before recording the preset and the remote cherry-override launch heals too. Healing takes only the credentials lock, so unrelated profile locks cannot block a gateway launch. Missing, flat (pre-0.1.1), and already-healthy files (including records-only stores) are left untouched, and a missing file is never created for gateway-only users.

## Alternatives considered

- Healing only managed keys leaves user-owned stray top-level strings crashing DSH 0.1.1 with the same error, so every valid string entry is nested instead.
- Always writing the versioned layout would break users still on DSH 0.1.0, so flat documents stay flat for DSH to migrate itself.
- Passing the key through the child environment would expose it to every shell command DSH's terminal tools run; the existing env-stripping stays.
- Non-string, empty, or invalidly named top-level entries cannot live in `refs:` either and are left for DSH to report rather than silently destroying user data.

## Consequences

Direct and gateway launches converge on a file DSH 0.1.1 accepts. Stale managed secrets from older builds are removed from the top level; user keys are preserved by moving them under `refs:` without overwriting a usable nested value, while a null or empty nested entry is replaced by the saved top-level value. Non-string nested entries, sequence `refs`, and anchored entries still referenced elsewhere are left for DSH to report, and a failed gateway selection leaves the native preset untouched. A corrupt or manually broken file still fails fast with the file named in the error.

## Verification

- Regression — `pnpm exec vitest run src/main/services/deepSeekHarness` (95 tests on the rebased revision): empty files stay flat, scalar `refs` is repaired while sequence `refs` is preserved, conflicting usable nested values win over stale top-level duplicates, null/empty nested entries yield to the saved top-level value while non-string nested entries and aliased anchors (including anchored keys and anchors nested inside a managed entry's value) are preserved, records-only stores are untouched, healing is idempotent and ignores unrelated profile locks, gateway selection heals without writing a secret and without persisting the preset on failure, and the cherry-override launch heals too.
- Fault evidence — four deliberate faults each failed the new tests at their intended assertions and the restored implementation passes all 95: treating any nested presence as usable deleted the only saved credential behind null/empty/non-string nested entries; ignoring referenced anchors threw `Unresolved alias` on serialization; checking only a top-level value's own anchor threw `Unresolved alias` for an anchored key and for an anchor nested inside a managed entry's value; healing under all profile locks timed out after 2s on an externally held `profiles/headless/package.json.lock`.
- Regression — `oxlint` and `oxfmt --check` pass on the touched files.
