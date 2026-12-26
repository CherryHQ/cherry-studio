---
name: agent-notes
description: Use when deciding whether a Cherry Studio change needs an Agent Note, authoring or reviewing a Spec, recording a durable bug-fix decision, moving a note between proposed/implemented/rejected/archived, or checking supersession and stacked Spec approval.
---

# Agent Notes

Read [the Agent Note rules](../../notes/README.md) before acting. Agent Notes preserve revisitable decisions; they do not replace current code, reference docs, issues, or PR discussion.

## Classify the change

Every human-authored PR declares an Agent Note or an explicit `N/A` reason. Automation-authored PRs (repository workflows and Dependabot) are exempt from this metadata requirement, not from normal validation.

The class names the decision's subject; it does not force every note to start as proposed. Choose the initial lifecycle from whether the target needs a Spec and whether the decision has already shipped.

- Use `N/A` for a local or mechanical edit that restores an existing contract without a durable tradeoff.
- Write an implemented `bug-fix` note in the same PR when the repair changes failure, compatibility, security, concurrency, atomicity, lifecycle, or another choice likely to be reversed without its root cause.
- A small, completed testing or other durable decision that does not meet the Spec-first threshold may enter its owning class as implemented.
- Start substantial feature, architecture, process, and simplification work with a proposed Spec.
- Start any class as proposed when behavior, ownership, ACs, alternatives, or risks need review.

## Check the active tree first

Search by domain terms, mechanism names, paths, and rejected alternatives. Classify the result as new, same owner, partial supersession, or full supersession. Update the existing owner when possible. Partial supersessions stay active and cross-linked. Full supersession must preserve every unique rationale, alternative, consequence, and verification fact; deleting an old note requires explicit human approval.

To seal a fully superseded or settled `implemented` / `rejected` note whose rationale now lives in an active domain `README.md` (`INV-*`), source `/** @quirk ... */` + regression test, or successor note, use `pnpm agent-notes:archive --note <path> --disposition <B1|B2|B3|B4|superseded> --successor "<target>"`. Never archive a `proposed` note directly or archive solely by age, merge status, or moved code. Archived files live read-only under `.agents/notes/archived/` with SHA-256 seals in `.agents/notes/archived/manifest.json` and are hidden from default search by root `.rgignore`.

## Spec-first stack

1. Create the bottom Spec branch and proposed bilingual note.
2. Give observable acceptance criteria contiguous `AC` IDs and a verification owner.
3. Create the Spec PR through `gh-create-pr`; `Spec PR` is `This PR`.
4. Implementation may begin once the Spec PR exists; no explicit human Approval or Spec merge is required to start.
5. Create implementation layers with `gh-stack`. Each PR links the Spec and lists its AC coverage.
6. A material behavior, ownership, AC, alternative, or risk change belongs on the Spec branch. Rebase upstack and rerun checks affected by the change; no renewed Approval is required to continue implementation.
7. The final layer moves all three pair artifacts to `implemented/`, rewrites shipped reality in present tense, and maps every AC to actual evidence.

Before deciding step 7, run `gh stack view --json`. If it exits 2, follow the `gh-stack` skill's remote-discovery procedure; missing local metadata does not prove the PR is standalone. For a stack, inspect the current layer and every downstack implementation PR, then aggregate only ACs backed by verification that was actually run. Intermediate layers keep the note proposed; only the final layer whose cumulative evidence covers every AC in the current Spec performs the transition. Do not infer finality from branch order alone.

After `gh stack sync`, rerun `pnpm change:scope` against every live PR base and rerun only checks invalidated by the rewritten scope. A successful sync is not validation.

## Rejection

Only an explicit human decision moves a proposed note to rejected. Discussion, silence, and `CHANGES_REQUESTED` do not. Preserve a rejected note only when its evidence prevents a plausible repeated mistake; otherwise close the unmerged exploration without adding repository noise. Stop and close any implementation layers after rejection.

## Validation

For a lifecycle move (`proposed → implemented|rejected` or `implemented|rejected → archived`), run `pnpm agent-notes:check-transition --base <verified-spec-ref>` in addition to `pnpm docs:check-notes`, `pnpm docs:check-archived`, the scoped pairing write/check, `pnpm docs:check`, and `git diff --check`. The transition checker validates the declared direction, AC mapping, and archive seals; it never decides rejection or stack completion. Report only evidence actually run.
