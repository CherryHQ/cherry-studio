# Agent Note: Binary installs require a registry sha256

Status: implemented

English | [中文](2026-12-19-binary-install-requires-sha256.zh.md)

## Problem

`installBinaryAgent` compared a downloaded agent archive against the registry's `sha256` only when the entry carried one: a missing digest skipped the check silently, and the archive was extracted, marked executable and published as the agent's launcher. The registry schema keeps `sha256` optional and an archive URL only has to be `https://`, so an entry without a digest accepted any content from any HTTPS host as an installed, runnable agent. The gap is active, not theoretical: at the time of writing, 37 of the 149 binary platform entries in the live registry omit the digest (`devin`, `cursor`, `junie`, `cortex-code` and `corust-agent` on every platform, `stakpak` and `vtcode` on most). Every other defense around the download is deliberate — a size cap, zip-slip checks, symlink rejection, strict tar, exclusive file creation — so the optional check reads as an omission rather than a position.

## Decision

`installBinaryAgent` requires `recipe.sha256`. An entry without one is rejected as the first statement of the function, before any download, directory creation or `chmod`, with `Agent registry entry has no SHA-256; refusing to install an unverified archive`; the message reaches the user through the existing install failure detail. The comparison is unchanged: a wrong digest still fails with `Agent archive SHA-256 mismatch` and nothing is published. The schema in `installRecipe.ts` keeps `sha256` optional on purpose (see Alternatives considered).

## Alternatives considered

Require `sha256` in the zod schema: the whole registry JSON is parsed at once, so one hash-less entry would fail every registry-backed lookup — npm and uv installs and the update check included — instead of only its own install. Check after the download: wastes bandwidth and stages the archive for an entry that can never be installed; the regression test pins the refusal before `fetch`. Warn and continue: a warning is the current behavior with extra code. Allow-list archive hosts or pin digests in the client: the registry serves archives from many hosts and changes them per release, so both break on the next publisher release.

## Consequences

A registry entry without `sha256` is not installable through Cherry until its publisher adds one, including the built-in `devin` and `cortex-code` presets; the user gets the reason instead of an unverified binary. Update and version checks do not pass through `installBinaryAgent` and keep reporting the available version, so an offered upgrade of such an entry fails at install time with the same message. Follow-up: `getVersion` should not offer an upgrade for an entry without `sha256`. The digest lives in the same unsigned registry JSON as the archive URL, fetched over TLS at install time, so the trust root is unchanged: the ACP registry operator plus TLS. This closes "missing means skip"; it does not defend against a replaced registry or CDN, which would need registry-side signing.

## Verification

- Regression — `src/main/services/cliHost/__tests__/installBinary.test.ts` "refuses a registry entry without sha256 before downloading or writing anything": a recipe without `sha256` rejects with the registry message while `fetch`, `chmod`, the agents root and the launcher directory stay untouched. Red on the previous code (the call resolved with a launcher path); moving the check after the download fails it at the `fetch` assertion.
- Regression — `src/main/services/cliHost/__tests__/installBinary.test.ts` and `uninstall.test.ts`: existing fixtures now carry the real digest of the bytes they serve, so a correct digest still installs and upgrades, a wrong digest still fails with `SHA-256`, and the zip-slip, tar-symlink and `EEXIST` cases still reach their own assertions.
