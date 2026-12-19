# Agent Note: Equivalent GitHub ZIP archive URLs

Status: implemented

English | [中文](2026-12-13-github-archive-url-spelling-equivalence.zh.md)

## Problem

GitHub serves the same archive for `main.zip`, `main%2Ezip`, and `main.zip/`. Plugin preview sent the last two spellings to Git because the direct download check matched a ZIP suffix against the entire URL string.

The same check could send a GitHub URL such as `/download?file=main.zip` to the ZIP downloader even though its pathname ended in `download`.

## Decision

Keep GitHub repository parsing first. For the remaining HTTP and HTTPS URLs on `github.com`, inspect the final pathname segment. Split at the last literal or percent-encoded dot and decode the extension once. An extension equal to `zip`, ignoring case, selects direct download.

Pass the trimmed input to the downloader and return it as `sourceUrl`. Use the original stem for the fallback name so equivalent extensions produce the same fallback.

## Alternatives considered

- Extending the raw suffix check to accept escapes and trailing slashes would still allow a query or fragment to determine ZIP routing.
- Decoding the entire pathname before extracting the filename could turn an encoded slash into a separator and change the fallback name.

## Consequences

Repository and shorthand URLs retain archive and subpath selection. ZIP-named blob links select the file’s containing directory from the ref archive.

Other hosts keep the raw suffix check and existing fallback. Direct downloads use the existing redirect and byte limits, cancellation, extraction, sanitization, and package size checks.

## Verification

- Regression — `pnpm test:main src/main/features/plugins/__tests__/sourceFetcher.test.ts`: catches Git routing for the reported spellings, fallback name differences, downloads triggered by a query alone, and lost repository precedence for ZIP-named blob links.
