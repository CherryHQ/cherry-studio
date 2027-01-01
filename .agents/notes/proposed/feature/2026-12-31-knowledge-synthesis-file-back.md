# Agent Note: Let synthesis answers flow back into the knowledge base as provenance-carrying pages

Status: proposed

English | [中文](2026-12-31-knowledge-synthesis-file-back.zh.md)

## Problem

The knowledge base is retrieval-only: an answer that combines several documents is re-assembled from raw chunks at query time and then discarded, so cross-document understanding never accumulates, and nothing records which materials an analysis rested on. Issue #31382 asks for the first slice of a synthesis layer: a user-approved file-back path that stores the analysis as a distinguishable page carrying OKF provenance.

## Current behavior and evidence

- `kb_manage` (action `add`, type `note`) already writes a note into a base behind the user approval gate, but the captured snapshot carries only the four flat OKF keys (`type`, `title`, `resource`, `timestamp` in `okfFrontmatter.ts`) — no provenance, no trust record.
- `buildNoteSnapshotFile` hardcodes `type: 'Note'`; the same builder is shared by first index (`indexDocumentsJobHandler.ts`) and refresh (`reacquire.ts`), and `serialize`/`strip` are documented as exact inverses — any drift would make every snapshot hash as "modified".
- The chat renderer detects the kb_search no-result state by prefix-matching `KB_SEARCH_NO_MATCHES_PREFIX`, and the agent prompt's citation section (`citationInstructions.ts`, assembled in `builtinAgentPlugins.ts`) says nothing about saving an analysis back.
- OKF v0.2 defines what this needs: §5.1 `sources` (entry `resource` REQUIRED), §5.2 `generated`/`verified`, §4.1/§11 producer-added keys must not be rejected by consumers.

## Bounded context and domain model

- **Synthesis note** — a note the agent wrote into a base after combining two or more knowledge results, approved by the user in the same turn. Still an ordinary knowledge item; the distinction lives in its snapshot frontmatter.
- **Concept reference** — what the model passes on `kb_manage add`: `{conceptId, baseId?, title?}`, ids taken verbatim from a kb_search hit. It is an input shape, not a stored one.
- **Resolved source** (`resource` string) — the final reference persisted at approval time: `/<material path>` for same-base material, `kb://<baseId>/<material path>` for another base, each carrying the exact path the kb_search hit reported. `kb://` is a Cherry-owned scheme; only Cherry consumers resolve it.
- **Trust records** — `generated` (what produced the content, when) and `verified` (who confirmed it, when). `generated` is always stamped at the approval moment; `verified` (`human:owner`) requires approval evidence — proof from the approval layer that a user approval was actually consumed for this call — because `kb_manage` can be configured to run automatically, and an automatic execution has no human review to record.
- **Snapshot writer** — `buildNoteSnapshotFile` + `serializeOkfFrontmatter`, the only place frontmatter bytes are produced.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Source reference validation and `resource` resolution | `knowledgeLookup.ts` (kb_manage core) | Runs after user approval; never throws, returns steer strings on bad input |
| Persisted synthesis metadata shape | `KnowledgeSynthesisMetaSchema` in `@shared/data/types/knowledge` | Written by the add surface, read by the writer; not mutated afterwards |
| Frontmatter bytes (key order, single-line encoding) | `okfFrontmatter.ts` | Serialize/strip stay exact inverses; strip logic unchanged |
| Capture on first index and on refresh | `indexDocumentsJobHandler.ts`, `reacquire.ts` | Pass the persisted metadata through; no re-resolution |
| File-back offer and marking discipline | Agent prompt (citation guidance section) | Text-only; the write stays behind the existing approval gate |

## Invariants

- A note add without `sources` produces byte-identical snapshots to before this change; URL captures are untouched.
- Every persisted `sources` entry carries a `resource`; same-base entries are bundle-relative and cross-base entries are `kb://` URIs, each spelling the material path exactly as search reported it — no extension is added, so `report.txt` and `report.txt.md` keep distinct identities.
- A persisted `conceptId` is a canonical base-relative POSIX path: it passes `KnowledgeRelativePathSchema`, equals its own resolved-segment spelling (no `a/../b`, `./a`, empty segments), and contains no `\` — a reference cannot escape the base it names and cannot alias another document.
- `verified` appears only when the runtime consumed a human approval for this exact call; an automatic execution persists `generated` alone.
- Strip(serialized + body) returns the body byte-for-byte, whatever the new field values contain.
- The synthesis prompt section appears only when kb_search is citable for the session, never in web-only sessions; the save-offer paragraph (naming the write tool) appears only when `kb_manage` is reachable, spelled in the runtime's call form.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| User declines the file-back offer | Nothing is written | Ask again on a later answer |
| `sources` empty / entry missing `conceptId` / `conceptId` unsafe (escape, non-canonical, backslash) | The add is rejected with a steer message; nothing is written | Correct the ids from the kb_search output and retry |
| Synthesis add executed automatically (`kb_manage` set to auto-approve) | The synthesis is written with `generated` only — no `verified` record | Switch the tool back to prompt approval to earn the human record |
| Item stored but indexing later fails | Standard item lifecycle applies (`failed` status, retry) — the row already carries the resolved metadata | Re-index; capture reuses the stored metadata |
| Refresh (`reacquire`) of a synthesis item | Snapshot rewritten with the same `sources`/`generated`/`verified` and a new capture `timestamp` | None needed |
| An older build reads a Synthesis snapshot | Unknown frontmatter keys and the new type value are tolerated per OKF §11; the body strips back cleanly | None needed |

## Falsifiable assumptions and revisit conditions

- **Provenance belongs in the note item data, not a side table.** Revisit if synthesis metadata grows beyond what a snapshot should embed (e.g. per-claim footnotes).
- **A fixed verifier identity (`human:owner`) is enough when a human approved.** The desktop app has no account system; the approval gate is the actual authorization — but the record is written only on evidence that an approval response was consumed (chatGate), so auto-approved executions omit it. Revisit if multi-user sync arrives or the evidence channel extends to other runtimes.
- **`kb://` is safe to ship at v1.** Declared in the ticket as Cherry-owned; if maintainers prefer, resolution degrades to same-base-only by deleting one branch.
- **Prompt-level discipline is the right v1 carrier for the file-back offer.** No new tool or UI affordance. Revisit with the data-source list marking deferred as follow-up.

## Alternatives considered

- **A separate synthesis writer module.** Rejected: two writers must keep the serialize/strip inverse guarantee in sync — the module's own doc forbids that split.
- **Storing concept references (`{baseId, conceptId}` pairs) instead of resolved resources.** Rejected: violates the OKF §5.1 entry shape (`resource` REQUIRED) and pushes resolution into every reader.
- **A new `type: "synthesis"` add-source kind in kb_manage.** Rejected: provenance presence already distinguishes synthesis, and a fourth source kind would ripple through UI, conflict keys and the add surface for no added expressiveness.
- **Computing `verified.at` at snapshot capture time.** Rejected: capture runs inside an async index job, potentially minutes after approval; the approval moment is the semantically correct stamp.
- **Automatic background synthesis.** Out of scope by design (issue scope guard): every write stays user-approved.

## Proposal

1. Extend the OKF frontmatter with optional `sources` / `generated` / `verified` keys, encoded as single-line JSON (flow style) so `strip` stays unchanged and round-tripping holds for any quoted value.
2. Let the kb_manage add surface accept optional `sources` concept references on both the batch entry and the top-level single-note form (the prompt teaches the single-note form; a schema that declares `sources` only for batches strips it at parse time); the tool core validates them against the knowledge path rules, resolves each to a final `resource` (`/<material path>` same-base, `kb://<baseId>/<material path>` cross-base, verbatim), stamps `generated` with the approval-moment time, adds `verified` only when the approval layer proved a human approval, and stores the metadata on the note item.
3. When that metadata is present, the snapshot writer emits `type: "Synthesis"` with the provenance keys; plain notes and URL captures keep their exact current bytes. Refresh reuses the stored metadata.
4. Add a Synthesis file-back section to the citation guidance, present only when kb_search is citable: the write-tool save offer (resolved through the runtime's availability and naming mechanism, so each session sees its own call form) appears only when `kb_manage` is reachable, and the writing discipline — offer to save after 2+ combined results, mark single-source conclusions as low confidence at first mention, state contradictions at the merge point, and phrase cross-source connections as plain sentences — carries into read-only sessions without naming a tool they cannot call. This point takes over and extends the citation-section contribution owned by the [built-in agent components note](../../implemented/architecture/2026-12-18-builtin-agent-components.md) (AC16); that note remains current for everything else.

## Compatibility and migration

No schema migration: `synthesis` is an optional key inside existing note item data, and the new frontmatter keys follow OKF §4.1/§11 (producers may add, consumers must not reject). Existing snapshots and plain-note writes are byte-identical. Older app versions reading a Synthesis snapshot strip it correctly.

## Acceptance criteria

- AC1 — Serializing synthesis fields and stripping the block returns the body byte-for-byte, including values containing `---`, quotes and newlines (verification: unit)
- AC2 — A note add without `sources` and a URL capture produce byte-identical snapshots to the previous behavior (verification: unit)
- AC3 — An approved synthesis add persists `type: "Synthesis"` with per-entry `resource` values carrying the search-reported path verbatim: `/docs/a.md` for same-base (directory imports included), `kb://base/report.txt` for cross-base; `report.txt` and `report.txt.md` stay distinct (verification: unit)
- AC4 — `generated` carries the approval-moment ISO timestamp with actor `cherry-agent`; `verified` with `human:owner` is written only when the runtime proved a human approval was consumed for this call, and a single-note (top-level) `sources` call survives the tool schema into the synthesis write (verification: unit)
- AC5 — Invalid `sources` payloads (empty list, missing `conceptId`, climbing/absolute/non-canonical/backslash paths, path separators in `baseId`, top-level `sources` mixed with `items`) return steer messages naming `sources` and write nothing (verification: unit)
- AC6 — The assembled agent prompt includes the file-back discipline exactly when kb_search is citable and never in web-only sessions; the save offer naming the write tool appears only when `kb_manage` is reachable, in the runtime's call form (verification: unit)

## Risks

- Maintainer disagreement on the `kb://` scheme or the fixed verifier identity — both are single-point changes isolated in the tool core; the issue discussion is the channel.
- The prompt addition lengthens the citation section for knowledge sessions; kept deliberately short (two paragraphs) to limit token cost and instruction drift.
- Synthesis pages are indexed like any note, so a poor-quality analysis can pollute retrieval; mitigated by the approval gate and the `Synthesis` type making it identifiable for later filtering.
