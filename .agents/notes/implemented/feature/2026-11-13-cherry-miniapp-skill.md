# Agent Note: cherry-miniapp Skill and MiniApp authoring workflow

Status: implemented

English | [中文](2026-11-13-cherry-miniapp-skill.zh.md)

## Problem

<<<<<<< HEAD
Users can install `.miniapp` packages and use `window.cherry`, but could not go from a natural-language request to a generated, tested, installed and optionally published MiniApp inside Cherry Studio. Generated HTML or a package alone does not prove that the app runs under the real MiniApp protocol, CSP, bridge, permissions and quotas.

Before this work: no `.agents/skills/cherry-miniapp/`; `public-skills.txt` had no entry; `NewMiniAppPanel.tsx` offered only the `site` and `app` tabs; no `mini_app` agent tool, `miniapp-browser` or `mini_app.authoring.*` IPC existed. Existing foundations were reusable: Skill import (`SkillInstaller`, `skillArchive`, `skillRemoteSource`), MiniApp install (`features/miniApp/install/`), runtime (`MiniAppRuntimeService`, `bridge`, `protocol`, `partition`), capabilities (`features/miniApp/capabilities/`), grants and activity logs.

This note covers the complete request in #21646. It relates to, and does not replace, #19781, which owns the local create → preview → install flow for Agent-created Mini Apps.

## Decision

The work shipped in four independently merged stages, each with its own tests.

### Stage 1: Skill and packaging

A public Skill at `.agents/skills/cherry-miniapp/` ships `SKILL.md`, references for the contract, testing and publishing, a static template, `window.cherry` type declarations, and validate and package scripts. The scripts check the manifest, reject assets that reference a development server (including text assets over 1 MiB), build a deterministic ZIP and compute SHA-256 and size. The CLI entry guards normalize `process.argv[1]` through `pathToFileURL` so the documented `node <script>` invocation enters on Windows and in directories with spaces. ZIP and GitHub imports reuse the existing Skill installer; a repeated import reuses the installed Skill and never creates a duplicate.

### Stage 2: Isolated preview and control

A preview runs through the real MiniApp protocol, CSP, capability bridge, permission checks and quotas under a `preview-` runtime identifier with its own temporary directory, Electron partition and grants, keeping the manifest identity. Isolation is structural: the `preview-` namespace keeps partition, protocol host and grants disjoint from any installed app, and a 122-bit random suffix defuses collisions with registry-first resolution. The registry is in memory; closing, replacing or exiting a preview cancels requests, revokes control targets and releases resources, and abandoned trees are swept at startup. Sessions own their preview targets exclusively. `validate` accepts only artifact paths authorized for the session and returns an `artifactToken` bound to the package SHA-256; preview and install require the token. Automation can only address the bound preview page and has no action that reaches host consent UI.

### Stage 3: Creation and install entry points

The Add Mini App dialog has a "Create using Agent" tab. It binds the installed Skill directly and opens a chat session with the requirement draft pre-filled, reusing an empty placeholder topic; when the Skill is missing it only guides its import through the skills settings and never installs anything itself. `.miniapp` artifact cards carry "Preview and test" and "Install to Mini Apps" actions that name the attachment's file handle — main looks up the session's own token for that path and re-checks the digest before acting. Preview consent, installation and Launchpad addition are separate decisions: the artifact click is the preview consent, installation flows through the unchanged install consent dialog, and the post-install "Add to Launchpad" / "Not now" choice persists in `feature.mini_app.launchpad_prompt_dismissed`. Preview data, files and permissions never migrate into an installed app. The repair loop caps at three consecutive automated rounds; a capped package returns the evidence and recovery steps and consent surfaces refuse it until one validation succeeds.

### Stage 4: Publishing workflow

Publishing runs only on explicit user request; the workflow confirms the repository owner, license, application ID and hosting address first, defaulting to the user's public GitHub repository with GitHub Pages. `scripts/publish.mjs manifest` builds the hosted distribution manifest — the packaged manifest (which must not contain `package`) plus `package.url`, `package.sha256` and `package.size` taken from the final tested package bytes — at the immutable path `apps/<id>/<version>/<id>-<version>.miniapp`; the application ID is preserved across versions. `scripts/publish.mjs verify` is the read-back gate: hosted manifest, package and icon over HTTPS from one origin with redirects disabled, failing on any digest, size or version mismatch. The upload itself is not automated. `scripts/check-directory-submission.mjs` is the official-directory docs gate: only the bilingual root `README.md` and `README.zh-CN.md` entries may change, both together, and a duplicate app ID is rejected; "published", "submitted" and "merged" stay three separate states. Hosts without the authoring tools get generation and packaging only, with an upgrade prompt that makes no claim of real-runtime testing or installation.
=======
Users can install `.miniapp` packages and use `window.cherry`, but cannot go from a natural-language request to a generated, tested, installed and optionally published MiniApp inside Cherry Studio. Generated HTML or a package alone does not prove that the app runs under the real MiniApp protocol, CSP, bridge, permissions and quotas.

Current state (checked at `4cd7953b26`): no `.agents/skills/cherry-miniapp/`; `public-skills.txt` has no entry; `NewMiniAppPanel.tsx` offers only the `site` and `app` tabs; no `mini_app` agent tool, `miniapp-browser` or `mini_app.authoring.*` IPC exists. Existing foundations are reusable: Skill import (`SkillInstaller`, `skillArchive`, `skillRemoteSource`), MiniApp install (`features/miniApp/install/`), runtime (`MiniAppRuntimeService`, `bridge`, `protocol`, `partition`), capabilities (`features/miniApp/capabilities/`), grants and activity logs.

This note covers the complete request in #21646. It relates to, and does not replace, #19781, which owns the local create → preview → install flow for Agent-created Mini Apps. Overlap with #19781 is resolved by the open decision below.

## Decision
The work ships in four stages. Each stage merges independently and carries its own tests.

### Stage 1: Skill and packaging

Add a public Skill at `.agents/skills/cherry-miniapp/` with `SKILL.md`, references for the contract, testing and publishing, a static template, `window.cherry` type declarations, and validate and package scripts. Scripts check the manifest, reject assets that reference a development server, build a deterministic ZIP and compute SHA-256 and size. The Skill is listed in `public-skills.txt` only after the template validates and packages.

ZIP and GitHub imports reuse the existing Skill installer. A repeated import reuses the installed Skill and never creates a duplicate.

### Stage 2: Isolated preview and control

A preview uses the real MiniApp protocol, CSP, capability bridge, permission checks and quotas. It has its own runtime identifier, temporary directory, Electron partition and grants, and keeps the manifest identity. Preview storage and file backends are temporary. Closing, replacing or exiting a preview cancels requests, revokes control targets and releases resources. Abandoned previews are swept at startup.

Each chat session owns its preview targets. Sessions cannot control each other's targets. Closing, replacing or switching artifacts invalidates old targets immediately.

Host tools:

| Interface | Responsibility |
|---|---|
| `mini_app` | `validate`, `preview`, `status`, `install`, `pin`, `close` |
| `miniapp-browser` | Snapshot, click, type, wait, logs and screenshots, limited to the bound preview page |
| `mini_app.authoring.*` IPC | Preview and install requests, consent state, result notifications |

`validate` accepts only artifact paths authorized for the current session and returns an `artifactToken` bound to the package SHA-256. Preview and install require that token. Automation never interacts with host permission or installation confirmation dialogs. Preview AI calls use the existing default and quick model slots and record usage; a missing model configuration shows a configuration prompt.

### Stage 3: Creation and install entry points

The Add Mini App dialog gains a "Create using Agent" tab. It binds an installed Skill directly, or guides its import, then opens a session with a requirement draft. `.miniapp` artifact cards gain "Preview and test" and "Install to Mini Apps" actions that pass the session's artifact directly.

Preview consent, installation and Launchpad addition are separate user decisions. Preview data, files and permissions do not migrate into the installed app. `enabled` controls list state and `pinned` controls Launchpad. Installation rejects corrupt or replaced packages by re-checking the digest bound to the token.

The repair loop allows at most three consecutive automated repair rounds. After the third failure, installation and publishing stop and the session returns the evidence and recovery steps.

### Stage 4: Publishing workflow

Publishing runs only when the user explicitly requests it. Before publishing, the workflow confirms the repository owner, license, application ID and hosting address; the default is the user's public GitHub repository with GitHub Pages. The distribution manifest adds the download URL, SHA-256 and size. The packaged manifest does not contain `package`. Each version uses a new immutable package path, and the application ID is preserved.

After publishing, the hosted manifest, package and icon are read back over HTTPS from the same origin without redirects. Digest, size and version must match the final tested package. The app is then installed from its public URL and verified.

The official directory PR changes only the corresponding entries in `README.md` and `README.zh-CN.md`. It does not upload packages or build output. The workflow checks existing entries and PRs first. "Published", "submitted" and "merged" are reported as separate states.
>>>>>>> origin/main

## Alternatives considered

- Use a community Builder only to generate files: rejected as the complete solution because it does not provide host-integrated testing, direct installation or publishing. It may still serve as a reference.
- Implement only #19781: rejected because it leaves the independent Skill, bound test evidence, Launchpad choice and publishing unaddressed.
<<<<<<< HEAD

## Consequences

Preview evidence is session-local and structural rather than policy-checked; nothing about a preview survives a restart, which is the safe direction for abandoned state. Manual Electron verification of the preview stack and consent surfaces was not run in the authoring environment and remains for a reviewer with a desktop build. Publishing's upload step stays manual and user-confirmed by design; the scripts prepare and verify but never push. Hosts without the authoring tools deliver a validated package plus its SHA-256 with no claim of testing or installation.

## Verification

- AC1 — The Skill imports from ZIP and GitHub, and a repeated import reuses the installed Skill without creating a duplicate. Evidence: `src/main/features/plugins/skills/__tests__/PluginSkillDistribution.test.ts` installs the same local directory twice through `installSkillFromDirectory` and asserts the same installed id with exactly one skill row; existing tests cover the ZIP and GitHub sources through the same pipeline.
- AC2 — Packaging rejects an invalid manifest or an asset that references a development server, and produces a deterministic ZIP with matching SHA-256 and size. Evidence: `scripts/__tests__/cherryMiniappSkill.test.ts` (11 tests, `scripts` project): template validates; invalid id/version/description rejected; icon digest mismatch rejected; loopback asset references rejected including text assets over 1 MiB; network/permission pairing enforced; packaging byte-deterministic across runs with SHA-256 and size matching the written file.
- AC3 — A preview runs through the real protocol, CSP, bridge and permission checks, with its own runtime, temporary directory, partition and grants, and cannot read or write an installed app with the same ID. Evidence: `src/main/features/miniApp/preview/__tests__/MiniAppPreviewService.test.ts` opens previews under `preview-` runtime ids with their own tree, partition and grants and resolves them registry-first; the protocol/CSP/bridge stack is the installed apps' own, covered by `runtime/__tests__` (181 tests). Electron half not run: no desktop environment.
- AC4 — Preview targets are bound per session; closing, replacing or exiting invalidates them and cancels in-flight requests; abandoned previews are cleaned up at startup. Evidence: the same suite covers close-replace invalidation ordering, session teardown closing previews and revoking tokens, idempotent `closePreview`, the startup sweep, and cross-session refusal.
- AC5 — `validate` returns an `artifactToken` bound to the package SHA-256; preview and install reject a token whose package bytes have changed. Evidence: `preview/__tests__/artifactTokens.test.ts` and `authoringRequests.test.ts`: tokens bind session + SHA-256, swapped bytes are refused with `package-changed`, unknown and cross-session tokens are refused.
- AC6 — Automation operates only the bound preview page and cannot approve preview, installation or Launchpad consent. Evidence: `src/main/ai/tools/__tests__/miniappBrowser.test.ts` (10 tests): only a preview the calling session owns is addressable, no-session invocations are refused, and no tool action can address host consent UI; stage 3 keeps consent in the unchanged user-facing dialogs.
- AC7 — "Create using Agent" and artifact card actions bind the correct Skill and artifact without browsing internal data directories or installing a duplicate Skill. Evidence: `src/renderer/pages/miniApps/__tests__/CreateWithAgentTab.test.tsx` and `MiniAppArtifactActions.test.tsx` (5 renderer tests): the tab binds the installed Skill and opens a session with the draft, guides import when missing, and the card passes the session's handle to both actions.
- AC8 — Preview consent, installation and Launchpad pinning are separate decisions; "Add to Launchpad" and "Not now" persist and read back. Evidence: `authoringRequests.test.ts` (9 tests) covers Launchpad dismissal dedup and read-back; renderer tests cover the card's Launchpad decision display; the preference `feature.mini_app.launchpad_prompt_dismissed` persists "Not now".
- AC9 — After three consecutive failed repair rounds, installation and publishing stop and the returned evidence includes recovery steps. Evidence: `preview/repairRounds.ts` with 5 tests plus the `authoringRequests` refusal: a capped package returns the failing-round evidence and recovery steps and consent surfaces refuse it.
- AC10 — Publishing runs only on explicit user request; the hosted manifest, package and icon read back over HTTPS from the same origin without redirects, with matching digest, size and version. Evidence: `scripts/__tests__/cherryMiniappPublish.test.ts` (10 publish tests): the manifest builder emits the immutable path and the tested package identity, rejects a packaged manifest with a `package` block and a non-https base; the verifier accepts a matching publish and fails on tampered package bytes, redirects, cross-origin package URLs, version mismatch and plain http.
- AC11 — A directory submission changes only the bilingual README entries and reports published, submitted and merged as separate states. Evidence: the same suite's 4 docs-gate tests: entry-only bilingual change accepted; packages, build output, single-language and nested READMEs rejected; a duplicate app ID rejected; the CLI reports the three states separately.
- AC12 — Hosts without the authoring tools get generation and packaging only, with an upgrade prompt and no claim of real testing or installation. Evidence: `CreateWithAgentTab.test.tsx` asserts the missing-skill prompt limits the host to generation and packaging; the Skill's `references/testing.md` instructs hosts without the tools to deliver the package and SHA-256 and state that no real-runtime testing or installation happened.

### Addendum (2026-12-01): tool preview is a consent request, never an open

Correction to the stage-2 loop above: the `mini_app` tool's `preview` action no longer opens anything. Per #21646 ("operations requiring consent return a request state; the host presents the confirmation UI and the Agent queries the result"), `preview` proves the token and returns `consent-required` with the package identity; the preview opens only from the artifact card's "Preview and test" click (`mini_app.authoring.request_preview`, the stage-3 route), and the agent finds it with `status`. Token, digest, session and repair-cap refusals are unchanged, and no permission mode bypasses the request-state path: `MiniAppPreviewService.openPreview` has exactly one caller, the card's IPC route.
=======
- Preview in a regular browser or HTML iframe: rejected because it cannot verify `window.cherry`, permissions, storage isolation or installation.
- Bundle the Skill into the app or upload packages to the official directory repository: rejected because it conflicts with independent import and the directory's hosting boundaries.

## Verification
- AC1 — The Skill imports from ZIP and GitHub, and a repeated import reuses the installed Skill without creating a duplicate. (verification: unit; owner: Backend)
- AC2 — Packaging rejects an invalid manifest or an asset that references a development server, and produces a deterministic ZIP with matching SHA-256 and size. (verification: unit; owner: Backend)
- AC3 — A preview runs through the real protocol, CSP, bridge and permission checks, with its own runtime, temporary directory, partition and grants, and cannot read or write an installed app with the same ID. (verification: unit and Electron; owner: Backend)
- AC4 — Preview targets are bound per session; closing, replacing or exiting invalidates them and cancels in-flight requests; abandoned previews are cleaned up at startup. (verification: unit; owner: Backend)
- AC5 — `validate` returns an `artifactToken` bound to the package SHA-256; preview and install reject a token whose package bytes have changed. (verification: unit; owner: Backend)
- AC6 — Automation operates only the bound preview page and cannot approve preview, installation or Launchpad consent. (verification: unit and Electron; owner: Backend and QA)
- AC7 — "Create using Agent" and artifact card actions bind the correct Skill and artifact without browsing internal data directories or installing a duplicate Skill. (verification: renderer and Electron; owner: Frontend)
- AC8 — Preview consent, installation and Launchpad pinning are separate decisions; "Add to Launchpad" and "Not now" persist and read back. (verification: unit and renderer; owner: Frontend and Backend)
- AC9 — After three consecutive failed repair rounds, installation and publishing stop and the returned evidence includes recovery steps. (verification: unit; owner: Backend)
- AC10 — Publishing runs only on explicit user request; the hosted manifest, package and icon read back over HTTPS from the same origin without redirects, with matching digest, size and version. (verification: packaged artifact; owner: Backend)
- AC11 — A directory submission changes only the bilingual README entries and reports published, submitted and merged as separate states. (verification: docs gate; owner: Maintainer)
- AC12 — Hosts without the authoring tools get generation and packaging only, with an upgrade prompt and no claim of real testing or installation. (verification: renderer; owner: Frontend)

## Consequences
- Preview isolation could leak into the installed app through a shared partition or storage root. Tests must assert distinct roots and partitions.
- Automation could reach host confirmation dialogs. Targets must expose only the bound preview page.
- A repackaged artifact could reuse an old report. Tokens are bound to SHA-256, and any repackage invalidates them.
- The scope spans four stages and touches the MiniApp runtime, install and IPC layers. Each stage must merge with its own evidence before the next starts.

Open decisions before Stage 2 starts: whether to build on #19781 or in parallel with it; whether the preview registry persists for the startup sweep or stays in memory; whether publishing runs through scripts only or through Agent-driven `gh` calls.
>>>>>>> origin/main
