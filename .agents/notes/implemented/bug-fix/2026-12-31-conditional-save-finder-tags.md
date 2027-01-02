# Agent Note: Keep Finder tags during conditional file saves

Status: implemented

English | [中文](2026-12-31-conditional-save-finder-tags.zh.md)

## Problem

In #31270, the built-in Filesystem MCP edited the requested text successfully but removed the file's Finder tags. Its stale-edit protection uses a temporary file and atomic rename. The temporary file has the edited bytes and inherited mode, but lacks the original `com.apple.metadata:_kMDItemUserTags` extended attribute.

## Decision

On macOS, conditional buffer saves copy that single extended attribute to the temporary file through the system `xattr` command before flushing it. The path is already resolved to the target file, including when the caller uses a final symlink. The existing content-version check still runs after preparation and immediately before rename. An attribute-copy failure aborts the save and removes the temporary file.

Unconditional and explicit-mode writes retain their existing preparation path. The repair copies neither ACLs nor other extended attributes and does not change file permissions.

## Alternatives considered

- Revert to an in-place write. This would lose the atomic replacement and stale-edit protection that the MCP requires.
- Copy the original file with Node's `copyFile`. Both ordinary copies and APFS clone requests dropped the Finder tag in the local macOS check.
- Copy all file metadata with a native or external package. This adds a dependency and copies metadata beyond the reported contract.

## Consequences

Tagged conditional saves invoke the system tool three times. Untagged saves only list attributes. The command receives argument arrays and no shell. Its `-s` flag reads or writes the named inode without following a concurrently substituted symlink. Other platforms keep the existing behavior. The original file remains unchanged if metadata preparation fails. A tagged read-only file therefore rejects the edit when its temporary file rejects the tag write.

The copy reflects the tags read during preparation. It does not serialize changes made by another application after that read. The existing path-based replacement boundary remains in place.

## Verification

- Regression — Two macOS MCP regressions edit a tagged file through a normal path and an internal symlink, then verify the exact tag bytes, changed text, file mode, preserved link, and absence of temporary files. Both fail on the baseline because the tag is missing.
- Conditional-write coverage verifies that a removed target is not recreated and no temporary file remains. Existing stale-content checks, file utilities, path writers, and file-edit consumers run with explicit test paths.
- The replay opens fresh MCP clients for read, edit, and read again. The baseline loses the tag and the candidate preserves it while returning the edited text.
