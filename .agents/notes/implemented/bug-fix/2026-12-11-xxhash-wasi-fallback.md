# Agent Note: Ship the xxHash WASI fallback

Status: implemented

English | [中文](2026-12-11-xxhash-wasi-fallback.zh.md)

## Problem

[Issue #27181](https://github.com/CherryHQ/cherry-studio/issues/27181) reports that the Windows x64 xxHash native binding fails to initialize on an AMD A8-3850, preventing the app from starting. The upstream loader already attempts a WASI binding on native load failure, but the app did not install that package for its build targets.

## Decision

Install the loader's matching WASI package and require it at packaging time. The loader still tries the native binding first.

## Alternatives considered

Rebuilding the Windows binding with a lower CPU baseline requires maintaining a separate native artifact. Changing the hash algorithm would make previously stored hashes incomparable. The published fallback handles a native load failure through the existing loader and API.

## Consequences

The WASI package and its runtime ship with the app. Both bindings produce the existing XXH3-64 format, so persisted hashes remain comparable.

## Verification

- Regression — Both packaging suites passed (35 tests). The xxHash test injects a native loading error in a child process and checks whole and incremental input against a known XXH3-64 vector.
- Regression — Electron Builder's production dependency collector included the fallback and its runtime. The Windows x64 filters retained the WASM, loader, and worker files.

Startup on the reported Windows hardware still needs verification.
