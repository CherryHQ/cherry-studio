# Cherry Studio Windows Rust Installer & Updater

Native Windows installer, stub launcher, incremental updater, and release packager written in Rust.
See the architecture specification at
[`.agents/notes/proposed/architecture/2026-12-28-windows-rust-installer-updater.md`](../../.agents/notes/proposed/architecture/2026-12-28-windows-rust-installer-updater.md).

## Workspace layout

| Crate | Binary / Role | UI Dependency |
| --- | --- | --- |
| `crates/installer-core` | Pure Rust engine: Ed25519-signed `manifest.json`, Indexed Zstd `.csbundle`, single-range coalescing downloader, hardlink background staging, atomic `state.json` switch & crash rollback, NSIS in-place migration, Windows Shell registration (`IShellLinkW` + `IPropertyStore` AUMID, Uninstall registry, `cherrystudio://` protocol, Restart Manager). | None |
| `crates/installer-ui` | Pure-Rust native UI built on stable `longbridge/nsh` (`0.11.1`, Win32 + Direct2D on Windows), decoupled from `installer-core` behind the `UiHost` trait. | `nsh` `0.11.1` |
| `crates/cherry-launcher` | `<InstallRoot>\Cherry Studio.exe` — minimal zero-UI stub launcher that preserves OS identity (shortcuts, Start Menu, Taskbar `RelaunchCommand`, Tray GUID, login item, protocol, `app.user_data_path`) across version updates and handles automatic crash rollback. | None |
| `crates/cherry-updater` | `<InstallRoot>\updater.exe` — handles `--stage`, `--apply`, `--migrate-nsis`, `--uninstall`, and `--repair`. | `installer-ui` |
| `crates/cherry-setup` | `Cherry-Studio-<ver>-<arch>-setup.exe` — supports offline full install (appended `.csbundle` trailer) and thin online install from the same executable. | `installer-ui` |
| `crates/cherry-packager` | Build-time CLI producing `.csbundle`, Ed25519-signed `manifest.json`, offline `setup.exe`, and dev signing keypairs. | None |

## Development & testing

```bash
cd native/win-installer
cargo test --workspace
```

On Windows release builds (`x86_64-pc-windows-msvc` / `aarch64-pc-windows-msvc`), `.cargo/config.toml` enables `-C target-feature=+crt-static` so none of the installer/updater binaries depend on an external VC++ Redistributable.
