# Electron packaging hooks

`electron-builder.yml` registers the hooks in this directory:

- `before-pack.js`: prepares target native dependencies and bundled binaries, then filters foreign platform files.
- `after-pack.js`: installs the target Computer Use runtime from the SDK's matching npm platform package outside ASAR before signing, adjusts packaged license files and installs the pinned Linux SQLite artifact. Missing helpers or mismatched SDK/runtime versions fail the build; `.context` is only for development.
- `notarize.js`: notarizes the signed macOS application when credentials are configured.
- `mac-sign.js`: preserves the Electron signing policy, assigns empty entitlements to the system speech helper, and retries transient timestamp failures.
- `win-sign.js`: validates and signs Windows artifacts.
- `artifact-build-completed.js`: normalizes public release artifact names.

Build Windows MSIX packages for x64 and arm64 with `pnpm build:win:msix`.
The package displays the Cherry Studio tiles from `build/appx/`.

For a signed package, set the same `WIN_SIGN` and `CHERRY_CERT_*` settings used by
the Windows signing runner and pass `--config.appx.publisher` with the signer
certificate's exact subject. Package identity includes the publisher, so use
the same publisher for every update.

Native source compilation belongs alongside its code in `native/`. The file-association
addon lives in `native/external-app/`, with a shared Node-API bridge and platform adapters.
Shared binary download and Linux compatibility tooling remain in `scripts/download-binaries.js`
and `scripts/linux-native/`, since development and standalone validation also use them.

Before ASAR creation, `before-pack.js` extracts the WebAssembly bytes embedded in
`@techstark/opencv-js` and stages `opencv.wasm` beside `opencv.js` for offline OCR.
The build stops if the upstream loader changes. When upgrading OpenCV, check the
loader and WASM hashes, run `pnpm test:scripts scripts/__tests__/package-contents.test.ts`,
and verify local PaddleOCR with the packaged app offline.

Release and Preview prepare external tools with
`node scripts/release/prepare-tools.js prepare <windows|mac|linux> <all|x64|arm64>`.
Only Windows accepts `all`, preparing x64 then arm64. The packaging hook also runs
preparation for direct electron-builder invocations. Development keeps its existing
shared versioned cache.

Packaging downloads at most three tools concurrently and extracts them sequentially.
`CHERRY_BINARY_CACHE` selects an original-asset cache outside the checkout; without
it, packaging uses a checkout-scoped OS temporary cache. Assets under `complete/`
are keyed and checked by their pinned SHA-256 on reuse. Interrupted transfers live
under `partial/`, outside the Actions cache path, and are resumed by their owner.
Only complete verified assets are published. Resources receive private copies or
extracted files, so later packaging cannot modify the original cache. Invalid
entries are fetched again; an unavailable cache falls back to temporary downloads.
Logs report cache verification, transfer, asset verification, and extraction/install
intervals. Temporary files may be evicted by the OS.
