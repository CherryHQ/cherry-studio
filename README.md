# Manual `/compact` runtime evidence — cherry-studio#26868

Captured on macOS 27.2.1, UI language en-US, Electron dev builds of base `b63541152bf` and head `e2b4f65c879`.

1. base: composer locked (`contenteditable="false"`) while the agent compacts; typing is discarded.
2. head: composer stays editable (`contenteditable="true"`) while the agent compacts; the draft is typed during compaction.
3. head: pressing Enter during compaction does not submit; the composer reports the reason `Compacting context…`.
4. head: after compaction settles the draft is still in the composer.
5. base: after compaction settles the composer is empty — the draft typed during compaction was never accepted.
