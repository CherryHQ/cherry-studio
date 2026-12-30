---
name: agent-notes
description: Use when deciding whether a Cherry Studio change needs an Agent Note, creating, revising, or reviewing a Spec, recording a durable bug-fix decision, moving a note between proposed/implemented/rejected/archived, or checking supersession and stacked Spec approval.
---

# Agent Notes

Read [the Agent Note rules](../../notes/README.md) and applicable lifecycle directory `AGENTS.md` files before acting. Agent Notes preserve revisitable decisions; they do not replace current code, reference docs, issues, or PR discussion.

## Classify the change

Every human-authored PR declares an Agent Note or an explicit `N/A` reason. Automation-authored PRs (repository workflows and Dependabot) are exempt from this metadata requirement, not from normal validation.

The class names the decision's subject; it does not force every note to start as proposed. Choose the initial lifecycle from whether the target needs a Spec and whether the decision has already shipped.

- Use `N/A` for a local or mechanical edit that restores an existing contract without a durable tradeoff.
- Write an implemented `bug-fix` note in the same PR when the repair changes failure, compatibility, security, concurrency, atomicity, lifecycle, or another choice likely to be reversed without its root cause.
- A small, completed testing or other durable decision that does not meet the Spec-first threshold may enter its owning class as implemented.
- Start substantial feature, architecture, process, and simplification work with a proposed Spec.
- Start any class as proposed when behavior, ownership, ACs, alternatives, or risks need review.
- Every new `architecture` or `feature` note dated `2026-12-29` or later — whether `proposed`, directly `implemented`, or `rejected` — must use the Domain-First (DDD) format rather than the compact 5-section template.

## Reconcile decisions on every Spec change

Before drafting, revising, or reviewing a Spec, search `.agents/notes/{proposed,implemented,rejected}` across classes by domain terms, old and new names, paths, and rejected alternatives. Follow references in both directions. For each overlapping decision, compare the old instruction with the target, current writers, consumers, tests, and explicit human decisions. Identify what evidence ends the old obligation and when. A proposal alone cannot retire shipped behavior.

- **Same decision** — Update its owner in place when only facts or the scoped proposal change. Create a new owner for a genuinely new decision.
- **Still valid** — Keep independent contracts, including compatibility for existing consumers. State what the Spec must preserve and how to verify it.
- **Partial replacement** — Cross-link both active owners. Name the surviving scope and the replacement boundary in each. When the change takes effect, remove obsolete instructions from active guidance even if links already resolve.
- **Reversal or full replacement** — Write a successor and cross-link while both are active. Transfer all unique evidence and reasoning (see below). Explain what changed and mark the old instruction as superseded once effective. Reopening a rejected choice needs new evidence. Never relabel an implemented decision as rejected.
- **Unclear or competing proposals** — Surface the conflicting instructions, evidence and recommended disposition for human resolution. Keep proposals open absent an explicit verdict (see Rejection).

For any replacement, search active docs and notes in both languages for the old filename stem, anchors and mechanism names. Redirect operational references to the active owner, reserving archive links for history. Reread the referring passages for stale instructions and repeat the search after editing.

Summarize the evidence, surviving owner and any pending confirmation per affected decision in the PR or review. Recheck at implementation handoff against what actually shipped.

## Decide separately whether to archive a file

Apply [archive eligibility](../../notes/README.md#archived-notes) only to `implemented` or `rejected` notes. Verify the applicable B1–B4 or full supersession criteria across the whole file. If it mixes retired and live decisions, keep it active or first extract the live decisions into an active owner. Map every unique rationale, alternative, consequence and verification fact to its exact successor location. Read those targets. Keep the file active if any fact lacks a home. Never infer retirement from age, merge status or moved code.

Obtain human confirmation of the disposition before sealing. Deletion requires separate explicit approval. Run `pnpm agent-notes:archive --note <English-path> --disposition <B1|B2|B3|B4|superseded> --successor "<target>"`. Verify both existing languages moved, the active sidecar disappeared and each file has the intended successor and SHA-256 seal in `archived/manifest.json`. Sealed files are read-only and excluded from default search.

## Model domain boundaries before proposing or recording a solution

Follow the [Domain-First order](../../notes/README.md#architecture-spec-format) for every `proposed/architecture/` Spec (`>= 2026-12-26`) and every `architecture` or `feature` note across `proposed/`, `implemented/`, and `rejected/` (`>= 2026-12-29`). Never collapse a new `feature` or directly-created `implemented` note in these classes to the legacy 5-section format. `bug-fix`, `simplification`, `process`, and `testing` notes default to the compact 5-section format and should opt in to Domain-First whenever they introduce cross-context ownership, wire protocols, or state-machine recovery invariants.

Trace a concrete operation from input to observable result across bounded contexts. Name the domain concepts, identities, authoritative writer and consumers. Walk a failure and recovery through the same model. Show which invariant each boundary protects, what evidence would invalidate the design, and how that changes the choice between alternatives. Derive migration and observable ACs from those cases. Section checks cannot establish this reasoning.

## Spec-first stack

1. Create the bottom Spec branch and proposed bilingual note.
2. Give observable acceptance criteria contiguous `AC` IDs and a verification owner.
3. Create the Spec PR through `gh-create-pr`; `Spec PR` is `This PR`.
4. Check the applicable approval rules in the [Spec workflow](../../notes/README.md#spec-first-stack) and [proposed directory](../../notes/proposed/AGENTS.md) before starting implementation.
5. Create implementation layers with `gh-stack`. Each PR links the Spec and lists its AC coverage.
6. A material behavior, ownership, AC, alternative, or risk change belongs on the Spec branch. Rebase upstack and recheck approval requirements and rerun affected checks.
7. The final layer moves all three pair artifacts to `implemented/`, rewrites shipped reality in present tense, and maps every AC to actual evidence.

Before deciding step 7, run `gh stack view --json`. If it exits 2, follow the `gh-stack` skill's remote-discovery procedure; missing local metadata does not prove the PR is standalone. For a stack, inspect the current layer and every downstack implementation PR, then aggregate only ACs backed by verification that was actually run. Intermediate layers keep the note proposed; only the final layer whose cumulative evidence covers every AC in the current Spec performs the transition. Do not infer finality from branch order alone.

After `gh stack sync`, rerun `pnpm change:scope` against every live PR base and rerun only checks invalidated by the rewritten scope. A successful sync is not validation.

## Rejection

Only an explicit human rejection of the whole proposal moves it to rejected. Discussion, silence and `CHANGES_REQUESTED` do not constitute rejection. For a partial rejection, amend the Spec and affected layers. Preserve a rejected note only when its evidence prevents a plausible repeated mistake; otherwise close the unmerged exploration without adding repository noise. Stop and close implementation layers on full rejection.

## Validation

Review changed active English and Chinese pairs for semantic agreement before running `pnpm docs:check-pairing --write <pair>` then `pnpm docs:check-pairing <pair>`. Run `pnpm docs:check` (includes note format and archive seals) and `git diff --check`.

For lifecycle moves, also run `pnpm agent-notes:check-transition --base <verified-spec-ref> --head <committed-ref>`. Confirm the expected moves appear. The checker reads commits and validates structure, AC mapping and seals. It cannot decide supersession, rejection or stack completion. Report only evidence actually run.
