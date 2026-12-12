# Agent Note: GitHub source package archives

Status: implemented

English | [中文](2026-12-13-github-source-package-archives.zh.md)

## Problem

Before [#27281](https://github.com/CherryHQ/cherry-studio/pull/27281), the installer treated `/zipball/<ref>` and `/tarball/<ref>` links as repository roots and rewrote them to the default-branch zipball, so a `/zipball/<tag>` link could silently install the default branch. #27281 made unrecognized subpaths fail instead, and the reported `/zipball/main` link then fell through to the generic Git path and failed with `fatal: repository ... not found`. The only archive links that escaped that path were the URLs matching the existing direct-ZIP predicate — `.zip` at the end of the URL, optionally followed by a query or fragment — such as `/zipball/release.zip`; those were passed to the downloader unchanged, and the file name supplied the fallback package name (`release.zip` → `release`).

## Decision

Recognize `zipball` and `tarball` as GitHub archive actions that carry a ref. Preserve the raw pathname suffix after the action, including slashes, prefixes such as `refs/tags/...`, percent escapes, and refs ending in `.zip`. The installer handles ZIP archives, so a tarball link downloads the same ref through GitHub's zipball route.

An empty ref fails during URL parsing. Any failure up to and including download is terminal for either archive action and reports the pasted URL and the reason. ZIP validation failures also report both. Repository roots, `/tree`, `/blob`, direct `.zip` links, `/archive/refs/...`, and unrecognized subpaths follow their existing routes.

When package identity comes from the fallback name, both archive actions use the repository name. A skill collection keeps the same package ID when installed from the repository root or either archive URL.

## Alternatives considered

- Native TAR extraction would add a second extraction path with the same safety concerns and no benefit for installing the requested ref.
- Rewriting to the ref-less `api.github.com/.../zipball` endpoint would discard the ref and repeat the wrong-revision failure exposed by #27281.
- Restoring the pre-#27281 fall-through would silently install the default branch.

## Consequences

GitHub archive links now install the specified ref. An unknown ref can report an HTTP 404 where the installer previously could have silently installed `HEAD`.

## Verification

The following cases in [sourceFetcher.test.ts](../../../../src/main/features/plugins/__tests__/sourceFetcher.test.ts) pass:

- Regression — `installs zipball $ref without sending it to git or substituting HEAD` covers `main` and `refs/tags/v1.0.0` and checks the byte and redirect limits passed to the downloader.
- Regression — `downloads ZIP bytes for tarball %s without truncating or re-encoding the ref` covers slashes, percent escapes, and a ref ending in `.zip`.
- Regression — `keeps collection package IDs stable across GitHub repository and archive URLs` checks that the repository root, zipball, and tarball produce the same collection ID and that two repositories using `/zipball/main` receive distinct IDs.
- Regression — `reports a missing ref for /%s before HTTP or git access` checks that both archive actions reject an empty ref with the pasted URL and the reason before accessing the network or Git.
- Regression — `reports a 404 for an unavailable ref with the pasted tarball URL and skips git` checks that an HTTP 404 preserves the pasted tarball URL and the download error.
- Regression — `rejects $regression with the pasted archive URL and validation reason` covers ZIP path collisions and the file-count limit.
- Regression — `sends /issues to bounded git with the original URL instead of installing the available default branch` checks that an unrecognized GitHub subpath still reaches Git.
- Regression — `preserves GitHub repository root, tree, and blob URL resolution` and `downloads a GitHub tree URL whose branch name contains a slash` continue to pass.
- Regression — `downloads GitHub release and archive zip URLs directly instead of the repo default branch zipball` continues to pass for release asset and `/archive/refs/...` ZIP URLs.
