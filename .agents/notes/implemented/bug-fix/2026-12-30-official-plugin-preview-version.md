# Agent Note: Check official plugins against the Preview build’s base version

Status: implemented

English | [中文](2026-12-30-official-plugin-preview-version.zh.md)

## Problem

The [Preview workflow](../../../../.github/workflows/preview-release.yml) appends a commit ID to the desktop version. A signed plugin requiring `>=2.2.12 <3` disappeared from Discover on `2.2.12-preview-72357f3` because the range excludes prereleases. The same check blocked downloads.

## Decision

When [the official plugin host](../../../../src/main/features/plugins/package/official/runtime.ts) builds its compatibility target, use the base version only for `X.Y.Z-preview-<sha>` with exactly seven lowercase hexadecimal digits. Keep the full app version everywhere else. The SDK range and plugin release channel stay unchanged.

## Alternatives considered

Allowing all prereleases would also admit unrelated beta builds and still leave a Preview below the matching stable lower bound. Changing only the Discover filter would leave archive verification inconsistent.

## Consequences

Preview builds can use the same signed releases as their base version. If the workflow changes its version format, update the host and tests together.

## Verification

- Regression — [Official download tests](../../../../src/main/features/plugins/__tests__/officialDownload.test.ts) list and verify signed packages at and above the minimum version. They reject out-of-range Preview builds, a beta and an unrecognized suffix.
