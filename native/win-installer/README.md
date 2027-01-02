# Cherry Studio Windows Rust Installer & Updater

Native Windows installer, stub launcher, incremental updater, and release packager written in Rust.
See the architecture specification at
[`.agents/notes/proposed/architecture/2026-12-28-windows-rust-installer-updater.md`](../../.agents/notes/proposed/architecture/2026-12-28-windows-rust-installer-updater.md).

## Workspace layout

| Crate | Binary / Role | UI Dependency |
| --- | --- | --- |
| `crates/installer-core` | Pure Rust engine: Ed25519-signed `manifest.json`, Indexed Zstd `.csbundle`, single-range coalescing downloader, hardlink background staging, atomic `state.json` switch & crash rollback, NSIS in-place migration, Windows Shell registration (`IShellLinkW` + `IPropertyStore` AUMID, Uninstall registry, `cherrystudio://` protocol, Restart Manager). | None |
| `crates/installer-ui` | Cherry-branded native UI written in pure Rust on stable `longbridge/nsh` (`0.11.1`) + `nsh-shadcn` (`0.1.8`, Win32 + Direct2D on Windows, zero QuickJS/TSX runtime), decoupled from `installer-core` behind `UiHost` + `HostChannel`. | `nsh` `0.11.1`, `nsh-shadcn` `0.1.8` |
| `crates/cherry-launcher` | `<InstallRoot>\Cherry Studio.exe` — compact zero-UI stub launcher (~360–460 KB) that preserves OS identity (shortcuts, Start Menu, Taskbar `RelaunchCommand`, Tray GUID, login item, protocol, `app.user_data_path`) across version updates and handles automatic crash rollback. | None |
| `crates/cherry-updater` | Unified multi-mode installer/updater binary (~7–8 MB, single UI executable): acts as offline/online `Cherry-Studio-<ver>-<arch>-setup.exe` when launched with no subcommand or NSIS flags (`/S`, `/D=<path>`, `/allusers`), and as `<InstallRoot>\updater.exe` for `stage`, `apply`, `migrate-nsis`, `uninstall`, and `gc`. | `installer-ui` |
| `crates/cherry-packager` | Build-time CLI producing `.csbundle`, Ed25519-signed `manifest.json`, offline `setup.exe` (appending `.csbundle` trailer to `cherry-updater.exe`), and dev signing keypairs. | None |

## Development & testing

```bash
cd native/win-installer
cargo test --workspace
```

### Windows release build prerequisites

- On Windows release builds (`x86_64-pc-windows-msvc` / `aarch64-pc-windows-msvc`), `.cargo/config.toml` enables `-C target-feature=+crt-static` so none of the installer/updater binaries depend on an external VC++ Redistributable.
- **ARM64 (`aarch64-pc-windows-msvc`) requires LLVM (`clang`) on `PATH`**: `ring` (`0.17.14`) compiles ARM64 assembly via `clang` during both native Windows ARM64 builds and x64→ARM64 cross-compiles. Install LLVM (e.g. `winget install LLVM.LLVM` or the Visual Studio **C++ Clang Compiler for Windows** component) and ensure `clang` is on `PATH`, alongside `rustup target add aarch64-pc-windows-msvc` and Visual Studio 18 / 2022 MSVC ARM64 redistributables.
