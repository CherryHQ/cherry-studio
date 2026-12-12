# Agent Note: Reject ZIP archives with non-UTF-8 entry names

Status: implemented

English | [中文](2026-12-12-zip-non-utf8-entry-names.zh.md)

## Problem

Zip tools on Windows systems with a non-UTF-8 locale can write entry names in the system code page, such as GBK on zh-CN, without setting the UTF-8 flag or adding a Unicode path extra field. [zipSafety.ts](../../../../src/main/utils/zipSafety.ts) reads archives with node-stream-zip 1.15.0, which decodes every entry name as UTF-8 and stores entries in an object keyed by name. Invalid byte sequences become U+FFFD, so names of the same shape decode to the same string and all but one of those entries disappear. Skill and plugin ZIP imports that go through `extractSafeZip` then succeeded with garbled file names and silently lost files.

## Decision

`extractSafeZip` rejects an archive before extracting anything when any decoded entry name contains U+FFFD. The error names the archive subject and asks the user to re-create the archive with UTF-8 file names. The check runs before the containment and folded-path collision checks, so a rejected archive never creates the destination directory.

## Alternatives considered

- Decoding names in a legacy code page through node-stream-zip's `nameEncoding` option: the option applies one decoder to every entry and ignores the UTF-8 flag, so the code page would have to be guessed per archive (GBK, Shift-JIS, CP437 and others). A wrong guess writes wrong names without any signal, which is worse than an explicit failure.
- Switching to a ZIP library that exposes raw name bytes: this would rewrite the extraction path that every Skill, plugin and MCP package import shares, which is out of scope for a bug fix.
- Rejecting only when decoded names collide: archives without a collision would still extract garbled names.

## Consequences

Archives with legacy code-page names that used to import with garbled and possibly missing files now fail with an actionable message. ASCII-only archives and archives with valid UTF-8 names are unaffected. A UTF-8 name that genuinely contains U+FFFD is also rejected; such names are not expected in Skill or plugin packages. Decoding legacy names remains possible as a separate change if users need it.

## Verification

- Regression — `src/main/utils/__tests__/zipSafety.test.ts` builds an archive whose GBK-encoded names carry neither the UTF-8 flag nor a Unicode path field and expects `extractSafeZip` to reject it without creating the destination directory; on the pre-fix code the promise resolves instead.
