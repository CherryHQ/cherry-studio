# Agent Note: Release build performance with USB signing

Status: implemented

English | [中文](2026-11-13-release-build-performance.zh.md)

## Problem

The [release workflow](../../../../.github/workflows/release.yml) builds Global and CN on each OS. Every job repeats the full typecheck and JS compilation through [root build scripts](../../../../package.json), then packages both architectures. Windows jobs share one persistent signing machine whose private key is on a USB token accessed through the Windows CSP. Adding runners does not add signing hardware.

The [v2.2.1 run](https://github.com/CherryHQ/cherry-studio/actions/runs/43229565814) provides a diagnostic baseline: its two Windows jobs ran sequentially for about 61.5 minutes in total. Saving the CN pnpm store took 7.95 minutes and restoring it for Global took 6.58 minutes, while installation in each job took less than a minute. The Global macOS job spent about 11 minutes before Vite on typechecking, compared with about 2 minutes 45 seconds for the main, preload, and renderer Vite builds. These are observations from one run, not an estimated speedup. That run predates the current direct-to-COS upload flow; its archive-download delays are not evidence about the current transport.

[T3 Code's release workflow](https://github.com/pingdotgg/t3code/blob/5f85768394f417f5bd098ca7fe4fc41ef07a7cda/.github/workflows/release.yml) separates one JS bundle from platform/architecture packaging. Cherry needs edition-specific bundles and must retain its USB signing chain. This decision owns release packaging optimization; the [CI and local validation proposal](2026-10-01-ci-and-local-validation.md) continues to own validation selection and scheduling.

## Decision

### Measurement and release trust

Measure from release-run creation until the complete validated draft inventory is ready, including runner queue and setup time. Report environment-approval waiting, publication, and GitCode synchronization separately. Use Actions job/step timestamps first; add named timing spans inside build hooks only where those timestamps cannot distinguish native preparation, signing, notarization, and installer generation. Record success/failure, source SHA, workflow SHA, run attempt, runner type, platform, architecture, edition, cache state, artifact sizes, and runner minutes. Missing timings remain unknown rather than zero.

Preserve exact-source successful CI, branch/tag leases, complete inventory validation, the release Environment approval, and publication revalidation. Build inputs remain checked out at `expected_sha`; trusted release-control scripts remain pinned to the workflow SHA. A release source without the required build interface is reported as unsupported before expensive work, never supplemented with application code from main.

### First implementation layer: local store and build separation

The persistent Windows signing runner uses its local pnpm store without Actions store restore/save. It still runs a frozen-lockfile install with existing dependency policies and lifecycle scripts. The existing clean input can remove node_modules without discarding the store. Hosted macOS/Linux cache behavior remains unchanged in this layer. Source output directories are cleared before compilation so a warm checkout cannot contribute stale files.

Separate compile-only and package-only release entry points while preserving the checked development build commands. Formal release jobs use the successful exact-source CI result instead of rerunning the full typecheck. Preview and nightly workflows keep their current validation contract until deliberately migrated; they do not acquire an implicit typecheck bypass.

### Second implementation layer: edition bundles and parallel targets

Build Global and CN JS once each on Linux, including main, preload, every renderer entry, and utility-process entries. Audit build-time platform-dependent resolution before enabling reuse; platform decisions required at runtime must remain runtime decisions. Each bundle carries source SHA, edition, version, and a digest inventory. Packaging consumes only the matching successful bundle from the same run. It rejects a missing, altered, or mismatched bundle and never recompiles silently. Sentry debug identifiers and sourcemaps are generated and uploaded by the corresponding bundle job, preserving the existing upload failure policy.

Keep native modules, external production dependencies, speech helpers, Computer Use runtimes, and binary selection in target-specific preparation. Do not distribute a builder's node_modules as a portable application dependency tree. Cache immutable unsigned native outputs only when their inputs include source, patches, lockfile, Electron version/ABI, OS, architecture, toolchain, and Linux compatibility requirements. A miss rebuilds or uses the existing verified download path; a cache hit must pass the existing target/artifact checks. Signed applications and successful validation results are not native cache entries.

Split macOS and Linux packaging into edition/architecture jobs, using one hosted runner type per OS and the existing cross-architecture toolchain. Enable QEMU for Linux ARM64 Docker addon builds. Retain Linux GLIBC requirements and pinned native-artifact verification. Windows keeps one job per edition, preparing and packaging its two architectures sequentially on the USB signing machine. Internal Windows binaries are signed before installer creation; setup and portable containers are signed afterward. macOS keeps signing, notarization, and stapling before distribution.

Each target publishes an independent run/attempt/edition/platform/architecture inventory. An aggregation step merges the selected targets into the existing edition/platform contract consumed by [release selection](../../../../scripts/release/select-release-upload.js) and [COS assembly](../../../../scripts/release/release-cos.py). Conflicting filenames fail rather than overwrite. Updater manifests are merged by edition and platform with both architectures' file URLs, hashes, and sizes verified. Failed or missing targets prevent a complete draft. Single-platform repair retains the existing same-SHA baseline rules; sync-only consumes the recorded inventory without building. Finish by updating the [release runbook](../../../../docs/dev/contrib/release-workflow.md).

### Follow-up: independent edition pipelines and incremental draft uploads

Global and CN bundle jobs run independently, and each edition’s target matrix depends only on its own bundle. A reusable target workflow keeps application builds on read-only repository tokens. After each Global target uploads its validated COS inventory, a separate trusted job revalidates the live source, draft identity and run/source upload session, then uploads that target’s packages to the GitHub draft. Preparation creates the draft and invalidates the preceding session under the shared release-state lock. Finalization requires the current session, merges manifests, transfers only metadata, verifies the complete Global/shared attachment names and nonzero sizes, and records publication readiness only after every selected target and upload succeeds. CN files stay in COS. Same-SHA single-platform repair and sync-only keep their existing contracts.

All release-state writers use the built-in `queue: max` policy, preventing the default single pending slot from cancelling incremental uploads. They retain `cancel-in-progress: false`; the approval job still holds no lock. GitCode creates or updates release metadata once, uploads packages in batches of four independent SCF transfers with per-file retries and temporary files, waits for the batch to succeed, then uploads update pointers and verifies the published attachment list. The existing SCF concurrency quota and GitCode response limits remain operational constraints; no speedup is claimed from local fixtures.

### Rollout and optional Windows experiment

Deliver the first and second layers separately and compare complete successful runs with the same source, target inventory, signing policy, and matched runner/cache conditions. Report cold and warm results separately, including queue time and runner minutes; repeat comparable observations before claiming a sustained gain. No numerical speedup is promised from the historical sample. Any inability to run signed package, install, or update checks remains an explicit unverified AC rather than a passed local test.

After those measurements, retain one Windows runner unless Windows still determines draft readiness and the machine has spare capacity. Installing a second runner is a separate operational decision, outside the implementation ACs below. Such an experiment requires separate runner/work directories, a machine-wide lock around USB signing, and equivalent total-time/signature/install/update checks. Cloud signing, exporting the USB key, and Linux Windows-signing migration are outside this proposal.

Tool archive reuse and bounded download concurrency have a separate [proposal](2026-11-14-release-tool-downloads.md). This proposal retains ownership of the broader release pipeline and native compatibility requirements.

## Alternatives considered

- Add two Windows runners immediately. Defer: CPU/disk contention and USB/CSP behavior are unmeasured, while redundant cache transfer and typechecks are established costs.
- Move Windows signing to Linux as T3 Code does. Reject for this scope: the current USB/CSP signing arrangement must remain usable.
- Remove checks globally or reuse a green result from another SHA. Reject: only the exact-source formal-release CI gate replaces repeated typechecking.
- Share one bundle across editions or copy node_modules across platforms. Reject: edition configuration and native/runtime dependencies have different owners.
- Split architecture jobs without changing inventories. Reject: current COS edition/platform records and shared updater filenames can overwrite each other.
- Change package manager, compression, or distributed build framework first. Defer until measurements identify an additional bottleneck.

## Consequences

A Linux-generated JS bundle may embed a build-host-specific resolution; portability must be established before sharing it. Native caches can retain incompatible binaries if any input is omitted. More parallel jobs can increase setup cost, queueing, and runner minutes. Architecture splitting creates shared updater and COS inventory ownership that must be resolved before enabling parallel uploads. USB/CSP access and Apple notarization remain external constraints. New release entry points must reach the intended release source before the control workflow relies on them. Incremental uploads add runner setup and lock contention; they intentionally overlap transfer with unfinished builds rather than bypassing validation or publication approval. Local transport fixtures do not prove SCF quota, real GitCode behavior, signature validity, or production speedup. Historical timings cannot establish a gain for the current COS transport or a different runner configuration.

## Verification

- AC1 — `scripts/release/performance.mjs`, `scripts/__tests__/release-performance.test.ts`, and `.github/workflows/release.yml` report per-target setup/build/upload timings and separate draft readiness from approval, publication, and sync.
- AC2 — `.github/workflows/release.yml`, `scripts/release/validate-prepared-release.js`, `scripts/release/validate-release-state.js`, `scripts/__tests__/release-baseline.test.ts`, and `scripts/__tests__/release-workflow.test.ts` enforce exact-source CI, ref leases, inventory validation, and Environment approval.
- AC3 — `.github/workflows/release-target.yml` and `scripts/__tests__/release-workflow.test.ts` configure the persistent Windows signing runner to use its local pnpm store with frozen-lockfile installs and clean-mode rebuild support.
- AC4 — `package.json`, `scripts/release/js-bundle.js`, `.github/workflows/release.yml`, and `scripts/__tests__/release-workflow.test.ts` separate formal release compile/package entry points while retaining declared validation in dev, preview, and nightly workflows.
- AC5 — `scripts/release/js-bundle.js`, `scripts/release/js-bundle-cache.js`, `.github/workflows/release.yml`, `.github/workflows/release-target.yml`, and `scripts/__tests__/release-workflow.test.ts` build each edition JS bundle once per run with SHA/edition/digest verification and Sentry sourcemap upload.
- AC6 — `.github/workflows/release-target.yml`, `scripts/release/js-bundle-cache.js`, and `scripts/__tests__/release-workflow.test.ts` key native caches by source, patches, lockfile, Electron ABI, OS, architecture, and compatibility inputs.
- AC7 — `scripts/release/targets.js`, `scripts/release/merge-mac-manifests.js`, `scripts/release/select-release-upload.js`, `scripts/release/release-cos.py`, `scripts/__tests__/release-targets.test.ts`, `scripts/__tests__/release-upload.test.ts`, and `scripts/__tests__/release-cos.test.py` verify parallel target inventories, collision rejection, merged updater manifests, and repair/sync-only contracts.
- AC8 — `.github/workflows/release-target.yml`, `scripts/release/validate-release-artifacts.js`, and `docs/dev/contrib/release-workflow.md` retain Windows USB/CSP binary and installer signing, macOS notarization/stapling, and target artifact checks.
- AC9 — `scripts/release/performance.mjs`, `scripts/__tests__/release-performance.test.ts`, and `docs/dev/contrib/release-workflow.md` record matched run metadata and keep the release runbook aligned with delivered workflows.
- AC10 — `.github/workflows/release.yml`, `.github/workflows/release-target.yml`, and `scripts/__tests__/release-workflow.test.ts` decouple Global and CN bundle/packaging pipelines, keep build tokens read-only, and isolate incremental Global draft uploads.
- AC11 — `scripts/release/sync-gitcode.sh`, `scripts/release/gitcode-scf.py`, `scripts/release/gitcode-scf-handler.py`, and `scripts/__tests__/gitcode-sync.test.ts` cap GitCode package transfers at four concurrent uploads with isolated state, retries, and gated update pointers.
- AC12 — `scripts/release/validate-release-state.js`, `scripts/release/validate-prepared-release.js`, `.github/workflows/release.yml`, and `scripts/__tests__/release-workflow.test.ts` require exact Global/shared attachment names and nonzero sizes, reject stale sessions, and queue release-state writers with `queue: max`.
