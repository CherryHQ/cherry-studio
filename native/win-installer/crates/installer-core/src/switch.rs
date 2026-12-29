use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::bundle::{BundleSource, decompress_and_verify};
use crate::error::{InstallerError, Result};
use crate::manifest::{ReleaseManifest, RootBinaryEntry, verify_manifest};
use crate::staging::{
    installed_version_dir, stage_version, staging_version_dir, verify_directory_against_manifest,
};
use crate::state::{InstallScope, InstallState, atomic_replace};
use crate::ui_contract::{LockAction, ProgressEvent, ProgressPhase, UiHost};
use crate::win_shell::{
    ShellRegistrationOptions, find_blocking_processes, launcher_exe_path, register_windows_shell,
    terminate_processes, updater_exe_path,
};
use crate::{READY_MARKER_NAME, VERSIONS_DIR_NAME, sha256_file};

/// Check Restart Manager for processes locking any target path and let the UI resolve them.
fn ensure_no_blocking_processes(paths: &[PathBuf], ui: &dyn UiHost) -> Result<()> {
    let self_pid = std::process::id();
    for _attempt in 0..8 {
        let blocking: Vec<_> = find_blocking_processes(paths)
            .into_iter()
            .filter(|p| p.pid != self_pid)
            .collect();
        if blocking.is_empty() {
            return Ok(());
        }
        match ui.prompt_blocking_processes(&blocking)? {
            LockAction::Retry => {
                std::thread::sleep(Duration::from_millis(250));
            }
            LockAction::ForceClose => {
                let pids: Vec<u32> = blocking.iter().map(|p| p.pid).collect();
                terminate_processes(&pids);
                std::thread::sleep(Duration::from_millis(350));
            }
            LockAction::Cancel => return Err(InstallerError::Cancelled),
        }
    }
    Ok(())
}

/// Replace a root binary (`Cherry Studio.exe` stub or `updater.exe`) only if its digest changed.
/// On Windows, a running executable can be renamed aside to `.old` before placing the new file.
fn sync_root_binary(
    dst_path: &Path,
    entry: &RootBinaryEntry,
    bundle_source: &dyn BundleSource,
    logical_name: &str,
) -> Result<()> {
    if dst_path.is_file() && sha256_file(dst_path).ok().as_deref() == Some(entry.sha256.as_str()) {
        return Ok(());
    }
    let compressed = bundle_source.read_range(entry.range.offset, entry.range.length)?;
    let raw = decompress_and_verify(&compressed, &entry.sha256, logical_name)?;

    if let Some(parent) = dst_path.parent() {
        fs::create_dir_all(parent).map_err(|e| InstallerError::io(parent, e))?;
    }
    let tmp_path = dst_path.with_extension(format!("new.{}", std::process::id()));
    fs::write(&tmp_path, &raw).map_err(|e| InstallerError::io(&tmp_path, e))?;

    if dst_path.exists() {
        let aside = dst_path.with_extension("old");
        let _ = fs::remove_file(&aside);
        // Move running binary aside so replacement succeeds even if the updater is replacing itself.
        let _ = fs::rename(dst_path, &aside);
    }
    atomic_replace(&tmp_path, dst_path)?;
    Ok(())
}

/// Promote a verified staged version into `versions/<version>/`, update root binaries if changed,
/// atomically flip `state.json` (`pending_verification = true`), and refresh shell metadata.
pub fn apply_staged_version(
    install_root: &Path,
    manifest: &ReleaseManifest,
    trusted_public_key_b64: &str,
    bundle_source: &dyn BundleSource,
    ui: &dyn UiHost,
) -> Result<InstallState> {
    verify_manifest(manifest, trusted_public_key_b64)?;
    let stage_dir = staging_version_dir(install_root, &manifest.version);
    if !stage_dir.join(READY_MARKER_NAME).is_file() {
        return Err(InstallerError::StageNotReady {
            version: manifest.version.clone(),
            path: stage_dir,
        });
    }

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::Verifying,
        fraction: Some(0.25),
        message: format!("Verifying Cherry Studio {}...", manifest.version),
        detail: None,
        transferred_bytes: None,
        total_bytes: None,
    });
    verify_directory_against_manifest(&stage_dir, manifest)?;

    let target_dir = installed_version_dir(install_root, &manifest.version);
    ensure_no_blocking_processes(
        &[launcher_exe_path(install_root), target_dir.clone()],
        ui,
    )?;

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::Activating,
        fraction: Some(0.6),
        message: format!("Activating Cherry Studio {}...", manifest.version),
        detail: None,
        transferred_bytes: None,
        total_bytes: None,
    });

    if let Some(parent) = target_dir.parent() {
        fs::create_dir_all(parent).map_err(|e| InstallerError::io(parent, e))?;
    }
    if target_dir.exists() {
        fs::remove_dir_all(&target_dir).map_err(|e| InstallerError::io(&target_dir, e))?;
    }
    fs::rename(&stage_dir, &target_dir).map_err(|e| InstallerError::io(&target_dir, e))?;
    let _ = fs::remove_file(target_dir.join(READY_MARKER_NAME));

    if let Some(ref launcher_entry) = manifest.launcher {
        sync_root_binary(
            &launcher_exe_path(install_root),
            launcher_entry,
            bundle_source,
            "Cherry Studio.exe (launcher)",
        )?;
    }
    if let Some(ref updater_entry) = manifest.updater {
        sync_root_binary(
            &updater_exe_path(install_root),
            updater_entry,
            bundle_source,
            "updater.exe",
        )?;
    }

    let state = match InstallState::load(install_root) {
        Ok(mut existing) => {
            existing.activate_version(&manifest.version);
            existing.channel = manifest.channel.clone();
            existing.arch = manifest.arch.clone();
            existing
        }
        Err(_) => InstallState::new_initial(
            &manifest.version,
            &manifest.channel,
            &manifest.arch,
            InstallScope::PerUser,
        ),
    };
    state.save_atomic(install_root)?;

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::RegisteringShell,
        fraction: Some(0.9),
        message: "Updating Windows integration...".to_string(),
        detail: None,
        transferred_bytes: None,
        total_bytes: None,
    });
    register_windows_shell(&ShellRegistrationOptions {
        install_root: install_root.to_path_buf(),
        version: manifest.version.clone(),
        scope: state.install_scope,
        create_desktop_shortcut: true,
        create_start_menu_shortcut: true,
        // Never recreate a Desktop shortcut the user intentionally deleted.
        preserve_deleted_desktop_shortcut: true,
    })?;

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::Completed,
        fraction: Some(1.0),
        message: format!("Updated to Cherry Studio {}", manifest.version),
        detail: None,
        transferred_bytes: None,
        total_bytes: None,
    });
    Ok(state)
}

/// First-time fresh install into a user-selected directory (offline or online bundle source).
pub fn perform_fresh_install(
    install_root: &Path,
    scope: InstallScope,
    create_desktop_shortcut: bool,
    create_start_menu_shortcut: bool,
    manifest: &ReleaseManifest,
    trusted_public_key_b64: &str,
    bundle_source: &dyn BundleSource,
    ui: &dyn UiHost,
) -> Result<InstallState> {
    stage_version(install_root, manifest, trusted_public_key_b64, bundle_source, ui)?;

    // Seed initial state with requested scope so `apply_staged_version` preserves it.
    let mut state =
        InstallState::new_initial(&manifest.version, &manifest.channel, &manifest.arch, scope);
    let stage_dir = staging_version_dir(install_root, &manifest.version);
    let target_dir = installed_version_dir(install_root, &manifest.version);
    if let Some(parent) = target_dir.parent() {
        fs::create_dir_all(parent).map_err(|e| InstallerError::io(parent, e))?;
    }
    if target_dir.exists() {
        fs::remove_dir_all(&target_dir).map_err(|e| InstallerError::io(&target_dir, e))?;
    }
    fs::rename(&stage_dir, &target_dir).map_err(|e| InstallerError::io(&target_dir, e))?;
    let _ = fs::remove_file(target_dir.join(READY_MARKER_NAME));

    if let Some(ref launcher_entry) = manifest.launcher {
        sync_root_binary(
            &launcher_exe_path(install_root),
            launcher_entry,
            bundle_source,
            "Cherry Studio.exe (launcher)",
        )?;
    }
    if let Some(ref updater_entry) = manifest.updater {
        sync_root_binary(
            &updater_exe_path(install_root),
            updater_entry,
            bundle_source,
            "updater.exe",
        )?;
    }

    state.pending_verification = false;
    state.save_atomic(install_root)?;

    register_windows_shell(&ShellRegistrationOptions {
        install_root: install_root.to_path_buf(),
        version: manifest.version.clone(),
        scope,
        create_desktop_shortcut,
        create_start_menu_shortcut,
        preserve_deleted_desktop_shortcut: false,
    })?;

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::Completed,
        fraction: Some(1.0),
        message: format!("Installed Cherry Studio {}", manifest.version),
        detail: None,
        transferred_bytes: None,
        total_bytes: None,
    });
    Ok(state)
}

/// Convert an existing flat NSIS installation directory in place to the versioned Stub layout
/// while keeping the exact same `<install_root>` (preserving shortcuts, Tray GUID, and `userData`).
pub fn migrate_nsis_install(
    install_root: &Path,
    scope: InstallScope,
    manifest: &ReleaseManifest,
    trusted_public_key_b64: &str,
    bundle_source: &dyn BundleSource,
    ui: &dyn UiHost,
) -> Result<InstallState> {
    // Stage new version inside `<install_root>/staging/<ver>` first so failure leaves NSIS intact.
    stage_version(install_root, manifest, trusted_public_key_b64, bundle_source, ui)?;
    ensure_no_blocking_processes(&[launcher_exe_path(install_root)], ui)?;

    // Move flat NSIS files (everything except `staging/`, `versions/`, `state.json`, `updater.exe`)
    // into a temporary `.nsis-backup` folder before installing the stub so rollback is possible.
    let backup_dir = install_root.join(".nsis-backup");
    if backup_dir.exists() {
        let _ = fs::remove_dir_all(&backup_dir);
    }
    fs::create_dir_all(&backup_dir).map_err(|e| InstallerError::io(&backup_dir, e))?;

    for entry in fs::read_dir(install_root).map_err(|e| InstallerError::io(install_root, e))? {
        let entry = entry?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if matches!(
            name_str.as_ref(),
            "staging" | "versions" | "state.json" | "updater.exe" | ".nsis-backup"
        ) {
            continue;
        }
        let dst = backup_dir.join(&name);
        let _ = fs::rename(entry.path(), dst);
    }

    let state = perform_fresh_install(
        install_root,
        scope,
        true,
        true,
        manifest,
        trusted_public_key_b64,
        bundle_source,
        ui,
    )?;

    // Best-effort cleanup of old flat NSIS payload (including `Uninstall Cherry Studio.exe`).
    let _ = fs::remove_dir_all(&backup_dir);
    Ok(state)
}

/// Best-effort cleanup of version directories older than `active_version` and `previous_version`,
/// plus any leftover `.old` root binaries. Safe to run on startup; AV locks are silently deferred.
pub fn gc_stale_versions(install_root: &Path) {
    let Ok(state) = InstallState::load(install_root) else {
        return;
    };
    let versions_dir = install_root.join(VERSIONS_DIR_NAME);
    if let Ok(entries) = fs::read_dir(&versions_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let ver = name.to_string_lossy();
            let keep = ver == state.active_version
                || state.previous_version.as_deref() == Some(ver.as_ref());
            if !keep {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
    for root_old in ["Cherry Studio.old", "updater.old"] {
        let _ = fs::remove_file(install_root.join(root_old));
    }
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;
    use crate::bundle::{LocalBundleSource, pack_directory};
    use crate::manifest::{generate_signing_keypair, sign_manifest};
    use crate::ui_contract::HeadlessUiHost;

    #[test]
    fn fresh_install_then_upgrade_then_gc_keeps_only_active_and_previous() {
        let dir = tempdir().unwrap();
        let install_root = dir.path().join("Cherry Studio");
        let (priv_key, pub_key) = generate_signing_keypair();
        let ui = HeadlessUiHost {
            quiet: true,
            ..Default::default()
        };

        let launcher_bin = dir.path().join("launcher.exe");
        let updater_bin = dir.path().join("updater.exe");
        fs::write(&launcher_bin, b"stub-v1").unwrap();
        fs::write(&updater_bin, b"updater-v1").unwrap();

        let make_release = |ver: &str, asar_body: &[u8]| {
            let src = dir.path().join(format!("src-{ver}"));
            fs::create_dir_all(src.join("resources")).unwrap();
            fs::write(src.join("Cherry Studio.exe"), b"electron-runtime").unwrap();
            fs::write(src.join("resources/app.asar"), asar_body).unwrap();
            let bundle = dir.path().join(format!("{ver}.csbundle"));
            let mut m = pack_directory(
                &src,
                &bundle,
                ver,
                "x64",
                "latest",
                Some(&launcher_bin),
                Some(&updater_bin),
                3,
            )
            .unwrap();
            sign_manifest(&mut m, &priv_key, "k1").unwrap();
            (m, LocalBundleSource::open(&bundle).unwrap())
        };

        let (m1, b1) = make_release("2.3.0", b"asar-2.3.0");
        let s1 = perform_fresh_install(
            &install_root,
            InstallScope::PerUser,
            true,
            true,
            &m1,
            &pub_key,
            &b1,
            &ui,
        )
        .unwrap();
        assert_eq!(s1.active_version, "2.3.0");
        assert!(launcher_exe_path(&install_root).is_file());
        assert!(updater_exe_path(&install_root).is_file());

        let (m2, b2) = make_release("2.3.1", b"asar-2.3.1");
        stage_version(&install_root, &m2, &pub_key, &b2, &ui).unwrap();
        let s2 = apply_staged_version(&install_root, &m2, &pub_key, &b2, &ui).unwrap();
        assert_eq!(s2.active_version, "2.3.1");
        assert_eq!(s2.previous_version.as_deref(), Some("2.3.0"));
        assert!(s2.pending_verification);

        let (m3, b3) = make_release("2.3.2", b"asar-2.3.2");
        stage_version(&install_root, &m3, &pub_key, &b3, &ui).unwrap();
        apply_staged_version(&install_root, &m3, &pub_key, &b3, &ui).unwrap();

        gc_stale_versions(&install_root);
        assert!(!installed_version_dir(&install_root, "2.3.0").exists());
        assert!(installed_version_dir(&install_root, "2.3.1").exists());
        assert!(installed_version_dir(&install_root, "2.3.2").exists());
    }

    #[test]
    fn migrates_flat_nsis_directory_in_place_preserving_install_root() {
        let dir = tempdir().unwrap();
        let install_root = dir.path().join("D_CherryStudio");
        fs::create_dir_all(install_root.join("resources")).unwrap();
        fs::write(install_root.join("Cherry Studio.exe"), b"old-nsis-electron").unwrap();
        fs::write(install_root.join("Uninstall Cherry Studio.exe"), b"old-nsis-uninstaller").unwrap();
        fs::write(install_root.join("resources/app.asar"), b"old-asar").unwrap();

        let (priv_key, pub_key) = generate_signing_keypair();
        let ui = HeadlessUiHost {
            quiet: true,
            ..Default::default()
        };
        let stub = dir.path().join("stub.exe");
        let upd = dir.path().join("upd.exe");
        fs::write(&stub, b"new-rust-stub").unwrap();
        fs::write(&upd, b"new-rust-updater").unwrap();

        let src = dir.path().join("new-unpacked");
        fs::create_dir_all(src.join("resources")).unwrap();
        fs::write(src.join("Cherry Studio.exe"), b"new-electron").unwrap();
        fs::write(src.join("resources/app.asar"), b"new-asar").unwrap();
        let bundle = dir.path().join("migrated.csbundle");
        let mut manifest = pack_directory(
            &src,
            &bundle,
            "2.3.0",
            "x64",
            "latest",
            Some(&stub),
            Some(&upd),
            3,
        )
        .unwrap();
        sign_manifest(&mut manifest, &priv_key, "k1").unwrap();
        let source = LocalBundleSource::open(&bundle).unwrap();

        let state = migrate_nsis_install(
            &install_root,
            InstallScope::PerUser,
            &manifest,
            &pub_key,
            &source,
            &ui,
        )
        .unwrap();
        assert_eq!(state.active_version, "2.3.0");
        assert_eq!(fs::read(launcher_exe_path(&install_root)).unwrap(), b"new-rust-stub");
        assert!(!install_root.join("Uninstall Cherry Studio.exe").exists());
        assert_eq!(
            fs::read(installed_version_dir(&install_root, "2.3.0").join("resources/app.asar")).unwrap(),
            b"new-asar"
        );
    }
}
