# Agent Note: Require distinguishing fault evidence for business tests

Status: implemented

English | [中文](2026-11-29-business-test-fault-evidence.zh.md)

## Problem

Issue #24205 found business tests that could pass without checking the behavior named by the test. A passing suite or coverage percentage alone does not distinguish a correct implementation from a realistic fault.

## Decision

The [Testing Reference](../../../../docs/dev/references/testing/README.md#fault-evidence-for-new-or-materially-changed-business-tests) owns the policy. New or materially changed business tests identify an independent contract, a plausible fault, and an assertion verified through pass, fault failure, and restored pass. Import and compilation failures do not count. Authors record the evidence in the PR, not boilerplate test comments. Reviewers independently verify high-risk persistence, permission and race cases by rerunning the fault or inspecting its distinguishing assertion.

Enable the Vitest plugin and three scoped lint rules for the nine repaired suites. This is a bounded starting point, not a repository-wide lint rollout. The optional scroll-sync mutation pilot complements manual fault evidence; it is not a required CI job or a repository-wide score target.

## Alternatives considered

Coverage alone can execute code without checking its result. Mandatory mutation testing on every PR adds cost and runner constraints before a broader rollout is evaluated. Blanket lint suppression would leave the known assertion gaps undetected.

## Consequences

Authors and reviewers spend time proving that changed business tests can fail for the intended reason. Existing unchanged tests do not need a retroactive evidence rewrite. Policy changes update the reference and this note together. Mutation results must report uncovered paths separately from covered mutants; a 100% covered-mutant score is not complete source coverage.

## Verification

- Regression — Pinned Oxlint 1.94.0, isolated matching override: a deliberate conditional assertion passes without the plugin, fails with it, and the restored file passes. All nine scoped files pass the three rules after eleven conditional assertions were made unconditional. The full repository configuration hit a native allocator panic locally and remains a hosted-CI check.
- The changed file-entry and knowledge-schema suites pass 128 tests; scroll-sync passes seven tests. The prior nine-scenario fault evidence belongs to merged #25657.
- Stryker core and Vitest runner 10.1.1 on a disposable copy of the actual pilot files: 42 mutants, 29 killed, zero survived, 13 uncovered, zero errors. The uncovered mutants are in `createInputScrollHandler`, which the selected suite does not call. This is a coverage gap, not an artifact of disabling coverage analysis. See the pilot instructions in the reference.
