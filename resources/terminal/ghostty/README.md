# Ghostty assets

`manifest.json` pins the source revisions, Zig toolchain, and artifact SHA-256 hashes. `ghostty-vt.wasm` is the official libghostty-vt C ABI; `ghostty-write-pty.wasm` adapts its callback table to a JavaScript reply handler. Both are read-only assets, with no browser or native addon requirement.

The initial artifacts and bindings come from [T3 Code at the pinned revision](https://github.com/pingdotgg/t3code/tree/0a8aaa3ccb944dadb70054ae4ef2e29897b0db03/apps/web/src/terminal/ghostty). Its [VERSION](https://github.com/pingdotgg/t3code/blob/0a8aaa3ccb944dadb70054ae4ef2e29897b0db03/native/libghostty-vt/VERSION) identifies the Ghostty source used to build the WASM. The older revision cited in the architecture research is not this artifact's build identity.

The current engine is rebuilt from Ghostty revision `90c60853de95b1131cb560f443e429b22950bf1f` with Zig `0.17.1`. The build applies [ghosttySearch.patch](../../../scripts/terminal/ghosttySearch.patch) to a temporary source copy so the history search starts at the oldest page included by the active search, including wrapped overlap. The patch also keeps matches ending at the first active cell on screens without scrollback and releases the viewport cache allocation after a failed highlight copy. Drop each hunk when upgrading to a revision with the corresponding fix. The original T3 revision remains adaptation provenance, independently of this build identity. The callback trampoline also exposes Cherry's allocator callbacks for bounded native search allocations.

Licenses shipped with these assets:

- `LICENSE-GHOSTTY` — Ghostty, MIT; copyright 2024 Mitchell Hashimoto and Ghostty contributors.
- `LICENSE-T3` — adapter and callback trampoline, MIT; copyright 2026 T3 Tools Inc.

The pinned Canvas renderer and keyboard normalization are adapted in `src/renderer/components/terminal/`; their original MIT notices are retained. The renderer receives cells from Main and does not instantiate another VT engine.

The adapted bindings live in [the terminal engine](../../../src/main/services/terminal/README.md). Cherry changes load supplied bytes in Node, avoid a global runtime singleton, verify the build revision, accept normalized key input, expose the scrollback byte limit, omit transcript replay, exclude wide-cell spacers from row text, and keep old snapshots stable after later renders.

To rebuild from a clean checkout of the exact Ghostty revision and Zig version in the manifest:

```bash
node scripts/terminal/buildGhostty.mjs /absolute/path/to/ghostty /absolute/path/to/zig
```

The script verifies source/toolchain identity, builds into a temporary directory, and checks both hashes before replacing either asset. The callback source is [ghosttyWritePty.zig](../../../scripts/terminal/ghosttyWritePty.zig). Updating the pin requires reviewing the ABI bindings and re-running their real-WASM tests together.
