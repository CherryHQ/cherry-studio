# Agent Notes

English | [中文](README.zh.md)

An Agent Note records a decision a maintainer may reasonably revisit: the problem, the chosen behavior, what alternatives lost, the accepted cost, and the evidence that makes the result complete. It is repository rationale, not authority over current code.

## Layout and classification

Notes live at `{lifecycle}/{class}/yyyy-mm-dd-topic.md`.

Lifecycle:

- `proposed/` — a Spec whose implementation or verification is incomplete.
- `implemented/` — shipped reality, kept factually current.
- `rejected/` — an explicitly declined proposal retained only while its rationale prevents a plausible repeated mistake.

Class:

| Class | Use |
|---|---|
| `feature` | User- or model-facing capability. |
| `bug-fix` | Durable root cause and repair decision. |
| `simplification` | Removal or collapse of existing behavior or structure. |
| `architecture` | Shipped source ownership and dependency decisions. |
| `process` | Repository tooling, policy, and workflow. |
| `testing` | Test infrastructure and strategy. |

There is no `refactor` class. A refactor with a durable removal decision is a simplification; a mechanical refactor needs no note.

### Initial lifecycle selection

The class describes the subject of a decision; it does not force every note to begin as proposed. Choose the initial result from the need for a Spec and delivery state:

| Change shape | Initial result |
|---|---|
| Local or mechanical restoration of an existing contract | No note; declare `N/A — <reason>` in the PR. |
| Durable bug fix delivered and verified in the same PR | Create an implemented `bug-fix` note directly. |
| Small, completed testing or other durable decision that does not meet the Spec-first threshold | Create an implemented note in its owning class directly. |
| Substantial feature, architecture, process, or simplification | Create a proposed Spec before implementation. |
| Any decision whose target behavior, ownership, ACs, alternatives, or risks need review | Create a proposed Spec, regardless of class. |

`N/A` is a PR classification, not a note lifecycle. `rejected` is never an initial state: it records an explicit human verdict on an existing proposal.

### State transitions

```mermaid
stateDiagram-v2
    [*] --> Classify
    Classify --> NoNote: mechanical or existing contract
    Classify --> Proposed: Spec required before implementation
    Classify --> Implemented: durable decision already delivered

    NoNote --> [*]: PR records N/A reason
    Proposed --> Proposed: material edit updates stack and verification
    Proposed --> Implemented: final layer covers every AC
    Proposed --> Rejected: explicit human rejection
    Proposed --> [*]: unmerged exploration has no durable value

    Implemented --> Implemented: keep shipped facts current
    Implemented --> Successor: decision is reversed or fully superseded
    Rejected --> Successor: new evidence reopens the question
    Successor --> Proposed: successor requires a Spec
    Successor --> Implemented: successor is already delivered

    Implemented --> Archived: future only; no longer an active owner
    Rejected --> Archived: future only; rationale absorbed by successor
    Archived --> [*]: historical search only
```

`Successor` in the diagram means creating a new, cross-linked note; the old implemented or rejected record does not change back into proposed or implemented.

## When a note is required

Every human-authored PR declares an Agent Note or an explicit `N/A` reason in the PR template. Automation-authored PRs (repository workflows and Dependabot) are exempt from this metadata requirement, not from normal validation. A note is required for architecture choices, cross-module contracts, disk/configuration/wire formats, process policy, substantial features, and alternatives likely to be reconsidered.

A simple bug fix uses `N/A` when it restores an existing documented contract without introducing failure semantics, ownership, compatibility, or a durable tradeoff. It writes an implemented `bug-fix` note when the repair chooses among plausible alternatives, changes a persistent contract, protects security/concurrency/atomicity/lifecycle, or could reasonably be reverted by a future maintainer who lacks the root cause.

Prefer updating the note that already owns the decision. Do not add one note per commit or repeat PR narration.

## Spec-first stack

Substantial feature, architecture, process, and simplification work follows this sequence:

1. Create a bottom Spec PR containing a proposed bilingual Agent Note.
2. Give every acceptance criterion a stable `AC1`, `AC2`, ... identifier and name its verification owner.
3. Implementation may begin once the Spec PR exists; no explicit human Approval or Spec merge is required to start.
4. Use `gh-stack` to stack implementation PRs on that branch. Each layer links the Spec and lists the AC IDs it covers.
5. Put material behavior, ownership, AC, alternatives, or risk changes on the Spec branch; rebase the stack and rerun affected checks without waiting for renewed Approval.
6. Keep the note proposed through intermediate layers.
7. The final layer that satisfies all ACs moves and rewrites the note as implemented.

Spec and implementation can be reviewed together through the stack. Existing PR review and merge requirements still apply. Silence, `CHANGES_REQUESTED`, and discussion do not mean rejection.

Agents determine the lifecycle from the stack, not from one PR in isolation. Run `gh stack view --json`; exit code 2 means only that the checkout lacks local stack metadata, not that an existing PR is standalone on GitHub. Follow the `gh-stack` skill to discover and hydrate remote topology, then rerun the view before classifying the PR. For a stack, inspect the current layer and every downstack implementation PR, aggregate only ACs backed by actual verification, and transition the note only in the final layer when the cumulative evidence covers the complete current Spec. Stack synchronization never proves completion: after `gh stack sync`, rerun change scope and the invalidated checks for each live layer.

## File format

Every note starts with this exact header block, followed by the language switcher:

```markdown
# Agent Note: <title>

Status: <lifecycle>

English | Chinese counterpart: yyyy-mm-dd-topic.zh.md
```

A proposed note contains:

```markdown
## Problem
## Proposal
## Alternatives considered
## Acceptance criteria
## Risks
```

Acceptance criteria are observable outcomes, not implementation tasks:

```markdown
- AC1 — <observable result> (verification: unit | renderer | Electron | packaged artifact | docs gate)
```

Acceptance-criterion entries are machine-readable, single-line, top-level list items. Use the exact `-` form above;
entries expressed with alternative markers, indentation, block quotes, or multiline content are rejected. Code blocks
and raw HTML do not count as entries. Supporting context may remain in prose or list items that do not introduce
another AC ID.

An implemented note contains:

```markdown
## Problem
## Decision
## Alternatives considered
## Consequences
## Verification
```

Transitioned Specs map every AC to actual evidence. A direct bug-fix note may use `Regression` instead:

```markdown
- AC1 — `<command or test>`: <what regression it catches>
- Regression — `<command or test>`: <what regression it catches>
```

Verification entries follow the same single-line, top-level list rule.

A rejected note retains `Problem`, `Proposal`, and `Alternatives considered`, adds `Rejection rationale`, and uses:

```markdown
Status: rejected — <one-line decisive reason>
```

### Architecture Spec format

New `proposed/architecture/` Specs dated `2026-12-26` or later, and all `architecture` and `feature` notes across `proposed/`, `implemented/`, and `rejected/` dated `2026-12-29` or later, must use the Domain-First (DDD) Architecture Spec section order. Notes in `bug-fix`, `simplification`, `process`, and `testing` default to the compact 5-section format above and may opt in by including any Architecture Spec section (recommended whenever they introduce cross-context ownership, wire protocols, or state-machine recovery invariants). Domain modeling, ownership, invariants, failure handling, and falsifiable assumptions precede `## Alternatives considered` and `## Proposal` / `## Decision`:

```markdown
## Problem
## Current behavior and evidence
## Bounded context and domain model
## Ownership and boundaries
## Invariants
## Lifecycle, failure, and recovery
## Falsifiable assumptions and revisit conditions
## Alternatives considered
## Proposal
## Compatibility and migration
## Acceptance criteria
## Risks
```

- When transitioning an Architecture Spec to `implemented`, rewrite `## Proposal` as `## Decision`, replace `## Acceptance criteria` and `## Risks` with `## Consequences` and `## Verification`, and either omit or keep `## Current behavior and evidence` and `## Compatibility and migration` in their canonical slots.
- When transitioning an Architecture Spec to `rejected`, keep the domain sections, `## Alternatives considered`, and `## Proposal`, and replace `## Acceptance criteria` and `## Risks` with `## Rejection rationale`.
- `verify-agent-note-format.ts` rejects missing required sections, empty sections, duplicate headings, and any out-of-order section placement.

## Rejection and deletion

Only an explicit human decision moves `proposed` to `rejected`. A partial rejection amends the proposed note and updates the affected implementation layers; a discussion alternative stays inside `Alternatives considered`.

If the rejection rationale prevents a likely repeated mistake, convert and merge the rejected note before closing its Spec PR. If the exploration has no durable value, close the unmerged PR without adding repository noise. An implemented decision is never relabeled rejected; a new note supersedes it.

## Supersession

Before adding a note, search active notes by domain terms, mechanism names, paths, and rejected alternatives.

- New decision: create a note.
- Same decision: update the current owner.
- Partial supersession: keep both notes current and cross-link them.
- Full supersession: move every unique rationale, alternative, consequence, and verification fact into the new owner. Deleting the old note requires explicit human approval.

Do not rewrite a note into a different decision or use Git history as the only remaining rationale.

## Archived notes

Cherry Studio maintains a sealed `archived/` lifecycle under `.agents/notes/archived/<class>/` backed by `.agents/notes/archived/manifest.json` (SHA-256 hash, `archivedAt`, `disposition`, and `successor` for every archived file) and excluded from default search via root `.rgignore`.

Only an `implemented` or `rejected` note is eligible for archival, and only when:

- it is fully superseded, its single-point quirk has been sunk into source `/** @quirk ... */` + a regression test (`B1`), its domain invariant has been promoted to `INV-<DOMAIN>-NN` in `docs/dev/references/<domain>/README.md` (`B2`), its incident was promoted to `docs/dev/postmortem/` (`B3`), or it was a mechanical/UI fix without durable architectural tradeoff (`B4`);
- every unique rationale, alternative, consequence, and verification fact has been absorbed by the active successor;
- inbound links from active docs have been updated to the active owner or archived path; and
- a human confirms the disposition.

A `proposed` note never enters `archived/` directly. To archive a settled note, run:

```bash
pnpm agent-notes:archive --note <implemented|rejected path> --disposition <B1|B2|B3|B4|superseded> --successor "<active doc / INV-* / @quirk / test>"
```

The CLI moves both the English note and any existing `.zh.md` counterpart together into `.agents/notes/archived/<class>/`, removes the active `.i18n.yaml` pairing sidecar, and records SHA-256 seal entries for every moved file in `.agents/notes/archived/manifest.json`. Archived files are read-only and exempt from ongoing translation/format/link maintenance, while `pnpm docs:check-archived` verifies every seal against disk.

## Lifecycle transitions

`proposed → implemented` is a rewrite to shipped present tense: `Proposal` becomes `Decision`; plans and checklists become actual `Consequences` and `Verification`. Move the English file, Chinese file, and sidecar together.

`proposed → rejected` preserves what was considered, adds the explicit verdict and evidence, and stops every implementation layer. A later proposal with new evidence links the rejected record rather than erasing it.

`implemented|rejected → archived` seals a settled or superseded note via `pnpm agent-notes:archive`, preserving any existing `.zh.md` counterpart and recording matching SHA-256 entries in `.agents/notes/archived/manifest.json`.

Implemented notes keep paths, names, defaults, ownership, failures, and verification current. When implementation and a note disagree, determine whether the code is wrong or the factual realization changed; do not preserve a worse implementation merely to satisfy stale prose.

Before publishing a lifecycle move, run `pnpm agent-notes:check-transition --base <verified-spec-ref> [--head <ref>]`. The checker permits `proposed → implemented|rejected` (requiring a complete English/Chinese/sidecar move, exact 1:1 AC-to-verification mapping for implementation, and an explicit rejection reason for rejection) and `implemented|rejected → archived` (requiring archived counterparts for every language present before the move plus matching SHA-256 entries in `archived/manifest.json`). It validates a declared transition; it never decides that a proposal was rejected or that a stack is complete.

## Pairing and gates

Every active note (`proposed/`, `implemented/`, `rejected/`) and this README follow [the bilingual pairing contract](../../docs/dev/i18n/README.md). Sealed files under `.agents/notes/archived/` are exempt from ongoing pairing updates. Agent instruction files remain English-only.

Run:

- `pnpm docs:check-notes` for format and lifecycle structure.
- `pnpm docs:check-archived` for SHA-256 archive manifest seal integrity.
- `pnpm agent-notes:check-transition --base <verified-spec-ref>` for a lifecycle move.
- `pnpm docs:check-pairing <pair>` while editing a pair.
- `pnpm docs:check` before publishing documentation changes.

The [implemented documentation-governance decision](implemented/process/2026-08-18-docs-governance-and-spec-workflow.md) and [agent context engineering architecture decision](implemented/architecture/2026-12-25-agent-context-engineering-architecture.md) own this workflow.
