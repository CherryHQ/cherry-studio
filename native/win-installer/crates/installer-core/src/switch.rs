use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use crate::bundle::{BundleSource, decompress_and_verify};
use crate::error::{InstallerError, Result};
use crate::manifest::{ReleaseManifest, RootBinaryEntry, verify_manifest};
use crate::staging::{
    installed_version_dir, stage_version_with_progress_range, staging_version_dir,
    verify_staged_directory_fast,
};
use crate::state::{InstallScope, InstallState, atomic_replace};
use crate::ui_contract::{HeadlessUiHost, LockAction, ProgressEvent, ProgressPhase, UiHost};
use crate::win_shell::{
    ShellRegistrar, ShellRegistrationOptions, SystemShellRegistrar, find_blocking_processes,
    launcher_exe_path, schedule_delete_on_reboot, terminate_processes, updater_exe_path,
};
use crate::{READY_MARKER_NAME, STAGING_DIR_NAME, STATE_FILE_NAME, VERSIONS_DIR_NAME, sha256_file};

/// Check Restart Manager for processes locking any target file path and let the UI resolve them.
/// Returns an error if blocking processes persist after retry attempts are exhausted.
fn ensure_no_blocking_processes(paths: &[PathBuf], ui: &dyn UiHost) -> Result<()> {
    let self_pid = std::process::id();
    let file_paths: Vec<PathBuf> = paths.iter().filter(|p| p.is_file()).cloned().collect();
    if file_paths.is_empty() {
        return Ok(());
    }
    for _attempt in 0..8 {
        let blocking: Vec<_> = find_blocking_processes(&file_paths)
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
    let remaining: Vec<_> = find_blocking_processes(&file_paths)
        .into_iter()
        .filter(|p| p.pid != self_pid)
        .collect();
    if !remaining.is_empty() {
        let names = remaining
            .iter()
            .map(|p| format!("{} (PID {})", p.name, p.pid))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(InstallerError::RawIo(std::io::Error::other(format!(
            "files remain locked after retries by: {names}"
        ))));
    }
    Ok(())
}

const ACTIVATION_LOCK_NAME: &str = ".activation.lock";
const ACTIVATION_LOCK_STALE_SECS: u64 = 600;
const NSIS_BACKUP_DIR_NAME: &str = ".nsis-backup";

/// File lock held during install/activation so concurrent launcher `gc_stale_versions` runs
/// never delete a newly promoted version directory before `state.json` references it.
struct ActivationLock {
    path: PathBuf,
}

impl ActivationLock {
    fn acquire(install_root: &Path) -> Result<Self> {
        fs::create_dir_all(install_root).map_err(|e| InstallerError::io(install_root, e))?;
        let path = install_root.join(ACTIVATION_LOCK_NAME);
        if is_stale_lock(&path) {
            let _ = fs::remove_file(&path);
        }
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| InstallerError::io(&path, e))?;
        Ok(Self { path })
    }

    fn try_acquire(install_root: &Path) -> Option<Self> {
        if !install_root.is_dir() {
            return None;
        }
        let path = install_root.join(ACTIVATION_LOCK_NAME);
        if is_stale_lock(&path) {
            let _ = fs::remove_file(&path);
        }
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .ok()
            .map(|_| Self { path })
    }
}

impl Drop for ActivationLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn is_stale_lock(lock_path: &Path) -> bool {
    let Ok(meta) = fs::metadata(lock_path) else {
        return false;
    };
    let Ok(modified) = meta.modified() else {
        return false;
    };
    SystemTime::now()
        .duration_since(modified)
        .map(|age| age > Duration::from_secs(ACTIVATION_LOCK_STALE_SECS))
        .unwrap_or(false)
}

pub fn is_activation_locked(install_root: &Path) -> bool {
    let lock_path = install_root.join(ACTIVATION_LOCK_NAME);
    lock_path.exists() && !is_stale_lock(&lock_path)
}

/// Extract and verify a root binary from `bundle_source` without modifying `dst_path` yet.
fn extract_root_binary(
    entry: &RootBinaryEntry,
    bundle_source: &dyn BundleSource,
    logical_name: &str,
) -> Result<Vec<u8>> {
    let compressed = bundle_source.read_range(entry.range.offset, entry.range.length)?;
    decompress_and_verify(&compressed, &entry.sha256, logical_name)
}

/// Write pre-verified bytes to a root binary (`Cherry Studio.exe` stub or `updater.exe`) only if
/// its digest changed. On Windows, a running executable can be renamed aside to `.old` first.
fn install_root_binary_bytes(dst_path: &Path, expected_sha256: &str, raw: &[u8]) -> Result<()> {
    if dst_path.is_file() && sha256_file(dst_path).ok().as_deref() == Some(expected_sha256) {
        return Ok(());
    }
    if let Some(parent) = dst_path.parent() {
        fs::create_dir_all(parent).map_err(|e| InstallerError::io(parent, e))?;
    }
    let tmp_path = dst_path.with_extension(format!("new.{}", std::process::id()));
    fs::write(&tmp_path, raw).map_err(|e| InstallerError::io(&tmp_path, e))?;

    if dst_path.exists() {
        let aside = dst_path.with_extension("old");
        let _ = fs::remove_file(&aside);
        // Move running binary aside so replacement succeeds even if the updater is replacing itself.
        let _ = fs::rename(dst_path, &aside);
    }
    atomic_replace(&tmp_path, dst_path)?;
    Ok(())
}

fn require_root_binaries(
    manifest: &ReleaseManifest,
) -> Result<(&RootBinaryEntry, &RootBinaryEntry)> {
    let launcher = manifest.launcher.as_ref().ok_or_else(|| {
        InstallerError::InvalidManifest(
            "fresh install and NSIS migration require manifest.launcher".into(),
        )
    })?;
    let updater = manifest.updater.as_ref().ok_or_else(|| {
        InstallerError::InvalidManifest(
            "fresh install and NSIS migration require manifest.updater".into(),
        )
    })?;
    Ok((launcher, updater))
}

/// Promote a verified staged version into `versions/<version>/`, update root binaries if changed,
/// atomically flip `state.json` (`pending_verification = true`), and refresh shell metadata.
/// `bundle_source` is only required when `Cherry Studio.exe` or `updater.exe` changed digest.
pub fn apply_staged_version(
    install_root: &Path,
    manifest: &ReleaseManifest,
    trusted_public_key_b64: &str,
    bundle_source: Option<&dyn BundleSource>,
    ui: &dyn UiHost,
) -> Result<InstallState> {
    apply_staged_version_with_shell(
        install_root,
        manifest,
        trusted_public_key_b64,
        bundle_source,
        ui,
        &SystemShellRegistrar,
    )
}

pub fn apply_staged_version_with_shell(
    install_root: &Path,
    manifest: &ReleaseManifest,
    trusted_public_key_b64: &str,
    bundle_source: Option<&dyn BundleSource>,
    ui: &dyn UiHost,
    shell: &dyn ShellRegistrar,
) -> Result<InstallState> {
    verify_manifest(manifest, trusted_public_key_b64)?;
    let _lock = ActivationLock::acquire(install_root)?;

    let stage_dir = staging_version_dir(install_root, &manifest.version);
    if !stage_dir.join(READY_MARKER_NAME).is_file() {
        return Err(InstallerError::StageNotReady {
            version: manifest.version.clone(),
            path: stage_dir,
        });
    }

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::Verifying,
        fraction: Some(0.10),
        message: format!("Verifying Cherry Studio {}...", manifest.version),
        detail: None,
        transferred_bytes: None,
        total_bytes: None,
    });
    let last_verify_pct = std::sync::atomic::AtomicUsize::new(10);
    verify_staged_directory_fast(&stage_dir, manifest, |done, total| {
        let pct = 10 + (done * 45) / total.max(1);
        let prev = last_verify_pct.load(std::sync::atomic::Ordering::Relaxed);
        if pct >= prev + 2 || done == total {
            last_verify_pct.store(pct, std::sync::atomic::Ordering::Relaxed);
            ui.on_progress(ProgressEvent {
                phase: ProgressPhase::Verifying,
                fraction: Some((pct as f32 / 100.0).clamp(0.10, 0.55)),
                message: format!("Verifying Cherry Studio {}...", manifest.version),
                detail: None,
                transferred_bytes: None,
                total_bytes: None,
            });
        }
    })?;

    let target_dir = installed_version_dir(install_root, &manifest.version);
    ensure_no_blocking_processes(&collect_install_lock_targets(install_root, Some(&target_dir)), ui)?;

    // Fetch and verify any updated root binaries BEFORE modifying `versions/` or `state.json`.
    let launcher_bytes = match manifest.launcher {
        Some(ref entry)
            if sha256_file(&launcher_exe_path(install_root)).ok().as_deref()
                != Some(entry.sha256.as_str()) =>
        {
            let source = bundle_source.ok_or_else(|| {
                InstallerError::InvalidBundle(
                    "launcher binary changed; --bundle-file or --bundle-url is required".into(),
                )
            })?;
            Some((
                entry.sha256.as_str(),
                extract_root_binary(entry, source, "Cherry Studio.exe (launcher)")?,
            ))
        }
        _ => None,
    };
    let updater_bytes = match manifest.updater {
        Some(ref entry)
            if sha256_file(&updater_exe_path(install_root)).ok().as_deref()
                != Some(entry.sha256.as_str()) =>
        {
            let source = bundle_source.ok_or_else(|| {
                InstallerError::InvalidBundle(
                    "updater binary changed; --bundle-file or --bundle-url is required".into(),
                )
            })?;
            Some((
                entry.sha256.as_str(),
                extract_root_binary(entry, source, "updater.exe")?,
            ))
        }
        _ => None,
    };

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
        let mut deferred = Vec::new();
        remove_dir_all_resilient(&target_dir, &mut deferred)?;
    }
    fs::rename(&stage_dir, &target_dir).map_err(|e| InstallerError::io(&target_dir, e))?;
    let _ = fs::remove_file(target_dir.join(READY_MARKER_NAME));

    if let Some((sha, ref raw)) = launcher_bytes {
        install_root_binary_bytes(&launcher_exe_path(install_root), sha, raw)?;
    }
    if let Some((sha, ref raw)) = updater_bytes {
        install_root_binary_bytes(&updater_exe_path(install_root), sha, raw)?;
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
    shell.register(&ShellRegistrationOptions {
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
    perform_fresh_install_with_shell(
        install_root,
        scope,
        create_desktop_shortcut,
        create_start_menu_shortcut,
        manifest,
        trusted_public_key_b64,
        bundle_source,
        ui,
        &SystemShellRegistrar,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn perform_fresh_install_with_shell(
    install_root: &Path,
    scope: InstallScope,
    create_desktop_shortcut: bool,
    create_start_menu_shortcut: bool,
    manifest: &ReleaseManifest,
    trusted_public_key_b64: &str,
    bundle_source: &dyn BundleSource,
    ui: &dyn UiHost,
    shell: &dyn ShellRegistrar,
) -> Result<InstallState> {
    verify_manifest(manifest, trusted_public_key_b64)?;
    let (launcher_entry, updater_entry) = require_root_binaries(manifest)?;
    let _lock = ActivationLock::acquire(install_root)?;

    stage_version_with_progress_range(
        install_root,
        manifest,
        trusted_public_key_b64,
        bundle_source,
        ui,
        0.05,
        0.80,
    )?;
    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::Activating,
        fraction: Some(0.84),
        message: format!("Activating Cherry Studio {}...", manifest.version),
        detail: None,
        transferred_bytes: None,
        total_bytes: None,
    });
    // Verify and extract both root binaries before promoting any files.
    let launcher_raw =
        extract_root_binary(launcher_entry, bundle_source, "Cherry Studio.exe (launcher)")?;
    let updater_raw = extract_root_binary(updater_entry, bundle_source, "updater.exe")?;

    promote_verified_fresh_install(
        install_root,
        scope,
        create_desktop_shortcut,
        create_start_menu_shortcut,
        manifest,
        (&launcher_entry.sha256, &launcher_raw),
        (&updater_entry.sha256, &updater_raw),
        ui,
        shell,
    )
}

#[allow(clippy::too_many_arguments)]
fn promote_verified_fresh_install(
    install_root: &Path,
    scope: InstallScope,
    create_desktop_shortcut: bool,
    create_start_menu_shortcut: bool,
    manifest: &ReleaseManifest,
    launcher: (&str, &[u8]),
    updater: (&str, &[u8]),
    ui: &dyn UiHost,
    shell: &dyn ShellRegistrar,
) -> Result<InstallState> {
    let state = match InstallState::load(install_root) {
        Ok(mut existing) => {
            if existing.active_version != manifest.version {
                existing.previous_version = Some(existing.active_version);
                existing.active_version = manifest.version.clone();
            }
            existing.channel = manifest.channel.clone();
            existing.arch = manifest.arch.clone();
            existing.install_scope = scope;
            existing.pending_verification = false;
            existing.boot_failures = 0;
            existing
        }
        Err(_) => {
            let mut fresh = InstallState::new_initial(
                &manifest.version,
                &manifest.channel,
                &manifest.arch,
                scope,
            );
            fresh.pending_verification = false;
            fresh
        }
    };
    let stage_dir = staging_version_dir(install_root, &manifest.version);
    let target_dir = installed_version_dir(install_root, &manifest.version);

    // Detect and resolve running Cherry Studio processes locking an existing installation
    // (critical for same-version reinstalls so `versions/<ver>` never fails with os error 32).
    ensure_no_blocking_processes(&collect_install_lock_targets(install_root, Some(&target_dir)), ui)?;

    if let Some(parent) = target_dir.parent() {
        fs::create_dir_all(parent).map_err(|e| InstallerError::io(parent, e))?;
    }
    if target_dir.exists() {
        let mut deferred = Vec::new();
        remove_dir_all_resilient(&target_dir, &mut deferred)?;
    }
    fs::rename(&stage_dir, &target_dir).map_err(|e| InstallerError::io(&target_dir, e))?;
    let _ = fs::remove_file(target_dir.join(READY_MARKER_NAME));

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::Activating,
        fraction: Some(0.89),
        message: format!("Installing Cherry Studio {}...", manifest.version),
        detail: None,
        transferred_bytes: None,
        total_bytes: None,
    });
    install_root_binary_bytes(&launcher_exe_path(install_root), launcher.0, launcher.1)?;
    install_root_binary_bytes(&updater_exe_path(install_root), updater.0, updater.1)?;

    state.save_atomic(install_root)?;

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::RegisteringShell,
        fraction: Some(0.94),
        message: "Configuring Windows shortcuts...".to_string(),
        detail: None,
        transferred_bytes: None,
        total_bytes: None,
    });
    shell.register(&ShellRegistrationOptions {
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

fn restore_nsis_backup(install_root: &Path, backup_dir: &Path, moved_names: &[std::ffi::OsString]) {
    for name in moved_names {
        let src = backup_dir.join(name);
        let dst = install_root.join(name);
        if src.exists() {
            if dst.exists() {
                if dst.is_dir() {
                    let _ = fs::remove_dir_all(&dst);
                } else {
                    let _ = fs::remove_file(&dst);
                }
            }
            let _ = fs::rename(&src, &dst);
        }
    }
    let _ = fs::remove_dir(backup_dir);
}

/// Convert an existing flat NSIS installation directory in place to the versioned Stub layout
/// while keeping the exact same `<install_root>` (preserving shortcuts, Tray GUID, and `userData`).
/// Verifies every replacement file and root binary BEFORE moving legacy files, and automatically
/// restores the original NSIS layout if any post-move step fails.
pub fn migrate_nsis_install(
    install_root: &Path,
    scope: InstallScope,
    manifest: &ReleaseManifest,
    trusted_public_key_b64: &str,
    bundle_source: &dyn BundleSource,
    ui: &dyn UiHost,
) -> Result<InstallState> {
    migrate_nsis_install_with_shortcuts(
        install_root,
        scope,
        true,
        true,
        manifest,
        trusted_public_key_b64,
        bundle_source,
        ui,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn migrate_nsis_install_with_shortcuts(
    install_root: &Path,
    scope: InstallScope,
    create_desktop_shortcut: bool,
    create_start_menu_shortcut: bool,
    manifest: &ReleaseManifest,
    trusted_public_key_b64: &str,
    bundle_source: &dyn BundleSource,
    ui: &dyn UiHost,
) -> Result<InstallState> {
    migrate_nsis_install_with_options_and_shell(
        install_root,
        scope,
        create_desktop_shortcut,
        create_start_menu_shortcut,
        manifest,
        trusted_public_key_b64,
        bundle_source,
        ui,
        &SystemShellRegistrar,
    )
}

/// Return true only for top-level entries that belong to a flat NSIS / Electron Cherry Studio
/// installation so unrelated user files in a shared or custom directory are never deleted.
fn is_known_nsis_top_level_entry(name: &str, manifest_top_levels: &HashSet<String>) -> bool {
    let lower = name.to_ascii_lowercase();
    if manifest_top_levels.contains(&lower) {
        return true;
    }
    if matches!(
        lower.as_str(),
        "cherry studio.exe"
            | "uninstall cherry studio.exe"
            | "resources"
            | "locales"
            | "swiftshader"
            | "license"
            | "license.electron.txt"
            | "licenses.chromium.html"
            | "version"
            | "elevate.exe"
            | "v8_context_snapshot.bin"
            | "snapshot_blob.bin"
            | "icudtl.dat"
            | "chrome_100_percent.pak"
            | "chrome_200_percent.pak"
            | "resources.pak"
            | "vk_swiftshader_icd.json"
            | "debug.log"
    ) {
        return true;
    }
    matches!(
        Path::new(&lower).extension().and_then(|e| e.to_str()),
        Some("dll" | "pak")
    )
}

pub fn migrate_nsis_install_with_shell(
    install_root: &Path,
    scope: InstallScope,
    manifest: &ReleaseManifest,
    trusted_public_key_b64: &str,
    bundle_source: &dyn BundleSource,
    ui: &dyn UiHost,
    shell: &dyn ShellRegistrar,
) -> Result<InstallState> {
    migrate_nsis_install_with_options_and_shell(
        install_root,
        scope,
        true,
        true,
        manifest,
        trusted_public_key_b64,
        bundle_source,
        ui,
        shell,
    )
}

#[allow(clippy::too_many_arguments)]
fn migrate_nsis_install_with_options_and_shell(
    install_root: &Path,
    scope: InstallScope,
    create_desktop_shortcut: bool,
    create_start_menu_shortcut: bool,
    manifest: &ReleaseManifest,
    trusted_public_key_b64: &str,
    bundle_source: &dyn BundleSource,
    ui: &dyn UiHost,
    shell: &dyn ShellRegistrar,
) -> Result<InstallState> {
    verify_manifest(manifest, trusted_public_key_b64)?;
    let (launcher_entry, updater_entry) = require_root_binaries(manifest)?;
    let _lock = ActivationLock::acquire(install_root)?;

    // Stage and verify the full replacement (app files + both root binaries) BEFORE moving anything.
    stage_version_with_progress_range(
        install_root,
        manifest,
        trusted_public_key_b64,
        bundle_source,
        ui,
        0.05,
        0.80,
    )?;
    ensure_no_blocking_processes(&collect_install_lock_targets(install_root, None), ui)?;
    let launcher_raw =
        extract_root_binary(launcher_entry, bundle_source, "Cherry Studio.exe (launcher)")?;
    let updater_raw = extract_root_binary(updater_entry, bundle_source, "updater.exe")?;

    let manifest_top_levels: HashSet<String> = manifest
        .files
        .iter()
        .filter_map(|f| f.path.split(['/', '\\']).next())
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let updater_existed_before = updater_exe_path(install_root).exists();

    // Preserve any surviving backup from an earlier interrupted run rather than destroying it.
    let backup_dir = install_root.join(NSIS_BACKUP_DIR_NAME);
    if !backup_dir.exists() {
        fs::create_dir_all(&backup_dir).map_err(|e| InstallerError::io(&backup_dir, e))?;
    }

    let mut moved_names = Vec::new();
    for entry in fs::read_dir(install_root).map_err(|e| InstallerError::io(install_root, e))? {
        let entry = entry?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if matches!(
            name_str.as_ref(),
            STAGING_DIR_NAME
                | VERSIONS_DIR_NAME
                | STATE_FILE_NAME
                | ACTIVATION_LOCK_NAME
                | NSIS_BACKUP_DIR_NAME
                | "updater.exe"
        ) {
            continue;
        }
        if !is_known_nsis_top_level_entry(&name_str, &manifest_top_levels) {
            continue;
        }
        let dst = backup_dir.join(&name);
        if let Err(err) = fs::rename(entry.path(), &dst) {
            restore_nsis_backup(install_root, &backup_dir, &moved_names);
            return Err(InstallerError::io(&dst, err));
        }
        moved_names.push(name);
    }

    match promote_verified_fresh_install(
        install_root,
        scope,
        create_desktop_shortcut,
        create_start_menu_shortcut,
        manifest,
        (&launcher_entry.sha256, &launcher_raw),
        (&updater_entry.sha256, &updater_raw),
        ui,
        shell,
    ) {
        Ok(state) => {
            let _ = fs::remove_dir_all(&backup_dir);
            Ok(state)
        }
        Err(err) => {
            // Roll back partial new files and restore the legacy NSIS installation intact.
            let _ = fs::remove_dir_all(installed_version_dir(install_root, &manifest.version));
            let _ = fs::remove_file(install_root.join(STATE_FILE_NAME));
            let _ = fs::remove_file(launcher_exe_path(install_root));
            if !updater_existed_before {
                let _ = fs::remove_file(updater_exe_path(install_root));
                let _ = fs::remove_file(install_root.join("updater.old"));
            }
            restore_nsis_backup(install_root, &backup_dir, &moved_names);
            Err(err)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UninstallReport {
    pub removed_root: bool,
    pub removed_user_data: bool,
    pub deferred_paths: Vec<PathBuf>,
}

fn clear_readonly_recursive(path: &Path) {
    if let Ok(meta) = fs::metadata(path) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = fs::set_permissions(path, perms);
        }
    }
    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            clear_readonly_recursive(&entry.path());
        }
    }
}

/// Remove a directory tree with read-only attribute cleanup and brief retries for transient
/// Windows Defender / exiting-process file locks. Returns `Ok(true)` if fully removed, or
/// `Ok(false)` when a locked subtree was renamed aside and scheduled for delete-on-reboot.
fn remove_dir_all_resilient(dir: &Path, deferred_paths: &mut Vec<PathBuf>) -> Result<bool> {
    if !dir.exists() {
        return Ok(true);
    }
    clear_readonly_recursive(dir);
    let mut last_err = None;
    for attempt in 0..6 {
        match fs::remove_dir_all(dir) {
            Ok(()) => return Ok(true),
            Err(err) => {
                if err.kind() == std::io::ErrorKind::PermissionDenied {
                    clear_readonly_recursive(dir);
                }
                last_err = Some(err);
                if attempt < 5 {
                    std::thread::sleep(Duration::from_millis(150));
                }
            }
        }
    }

    let aside = dir.with_extension(format!("removing.{}", std::process::id()));
    let _ = fs::remove_dir_all(&aside);
    if fs::rename(dir, &aside).is_ok() {
        schedule_delete_on_reboot(&aside);
        deferred_paths.push(aside);
        return Ok(false);
    }
    Err(InstallerError::io(
        dir,
        last_err.unwrap_or_else(|| std::io::Error::other("failed to remove directory")),
    ))
}

fn push_runtime_lock_files(dir: &Path, out: &mut Vec<PathBuf>, seen: &mut HashSet<PathBuf>) {
    for rel in [
        crate::LAUNCHER_EXE_NAME,
        "resources/app.asar",
        "ffmpeg.dll",
        "chrome_elf.dll",
        "d3dcompiler_47.dll",
        "libEGL.dll",
        "libGLESv2.dll",
        "icudtl.dat",
    ] {
        let p = dir.join(rel);
        if p.is_file() && seen.insert(p.clone()) {
            out.push(p);
        }
    }
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file()
                && p.extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
                && seen.insert(p.clone())
            {
                out.push(p);
            }
        }
    }
}

/// Collect concrete file paths under `install_root` (and optional `target_version_dir`) for
/// Windows Restart Manager detection. Restart Manager only accepts file paths, not directories.
fn collect_install_lock_targets(
    install_root: &Path,
    target_version_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut targets = Vec::new();
    let mut seen = HashSet::new();
    push_runtime_lock_files(install_root, &mut targets, &mut seen);

    let versions_dir = install_root.join(VERSIONS_DIR_NAME);
    if let Ok(entries) = fs::read_dir(&versions_dir) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if dir.is_dir() {
                let exe = dir.join(crate::LAUNCHER_EXE_NAME);
                if exe.is_file() && seen.insert(exe.clone()) {
                    targets.push(exe);
                }
                let asar = dir.join("resources").join("app.asar");
                if asar.is_file() && seen.insert(asar.clone()) {
                    targets.push(asar);
                }
            }
        }
    }

    if let Some(target_dir) = target_version_dir
        && target_dir.is_dir()
    {
        push_runtime_lock_files(target_dir, &mut targets, &mut seen);
    }

    targets
}

/// Safely uninstall a verified Cherry Studio installation without deleting unrelated files.
/// Requires a valid `state.json` inside `install_root` to prove ownership before touching disk.
pub fn uninstall_installation(
    install_root: &Path,
    remove_user_data: bool,
) -> Result<UninstallReport> {
    uninstall_installation_with_ui(install_root, remove_user_data, &HeadlessUiHost::default())
}

pub fn uninstall_installation_with_ui(
    install_root: &Path,
    remove_user_data: bool,
    ui: &dyn UiHost,
) -> Result<UninstallReport> {
    uninstall_installation_with_options_and_ui(
        install_root,
        remove_user_data,
        crate::win_shell::default_electron_user_data_dir().as_deref(),
        &SystemShellRegistrar,
        ui,
    )
}

pub fn uninstall_installation_with_shell(
    install_root: &Path,
    remove_user_data: bool,
    shell: &dyn ShellRegistrar,
) -> Result<UninstallReport> {
    uninstall_installation_with_options(install_root, remove_user_data, None, shell)
}

pub fn uninstall_installation_with_options(
    install_root: &Path,
    remove_user_data: bool,
    user_data_dir: Option<&Path>,
    shell: &dyn ShellRegistrar,
) -> Result<UninstallReport> {
    uninstall_installation_with_options_and_ui(
        install_root,
        remove_user_data,
        user_data_dir,
        shell,
        &HeadlessUiHost::default(),
    )
}

pub fn uninstall_installation_with_options_and_ui(
    install_root: &Path,
    remove_user_data: bool,
    user_data_dir: Option<&Path>,
    shell: &dyn ShellRegistrar,
    ui: &dyn UiHost,
) -> Result<UninstallReport> {
    let state = InstallState::load(install_root)?;
    let _lock = ActivationLock::acquire(install_root)?;

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::WaitingForExit,
        fraction: Some(0.18),
        message: "Checking running Cherry Studio processes...".to_string(),
        detail: None,
        transferred_bytes: None,
        total_bytes: None,
    });
    let lock_targets = collect_install_lock_targets(install_root, None);
    ensure_no_blocking_processes(&lock_targets, ui)?;

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::RegisteringShell,
        fraction: Some(0.35),
        message: "Removing Windows shortcuts and registry entries...".to_string(),
        detail: None,
        transferred_bytes: None,
        total_bytes: None,
    });
    shell.unregister(install_root, state.install_scope)?;

    let mut deferred_paths = Vec::new();
    let dir_steps = [
        (VERSIONS_DIR_NAME, 0.55_f32),
        (STAGING_DIR_NAME, 0.72_f32),
        (NSIS_BACKUP_DIR_NAME, 0.80_f32),
    ];
    for (dir_name, frac) in dir_steps {
        ui.on_progress(ProgressEvent {
            phase: ProgressPhase::Staging,
            fraction: Some(frac),
            message: format!("Removing {dir_name}..."),
            detail: None,
            transferred_bytes: None,
            total_bytes: None,
        });
        let dir = install_root.join(dir_name);
        remove_dir_all_resilient(&dir, &mut deferred_paths)?;
    }

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::Activating,
        fraction: Some(0.88),
        message: "Cleaning up application files...".to_string(),
        detail: None,
        transferred_bytes: None,
        total_bytes: None,
    });
    for file_name in [
        "Cherry Studio.exe",
        "Cherry Studio.old",
        "updater.old",
        STATE_FILE_NAME,
    ] {
        let file = install_root.join(file_name);
        if file.exists() {
            clear_readonly_recursive(&file);
            if let Err(err) = fs::remove_file(&file) {
                schedule_delete_on_reboot(&file);
                deferred_paths.push(file);
                if file_name == STATE_FILE_NAME {
                    return Err(InstallerError::io(
                        install_root.join(STATE_FILE_NAME),
                        err,
                    ));
                }
            }
        }
    }

    // Clean up any per-machine `%ProgramData%` boot-state mirror if present.
    if state.install_scope == InstallScope::PerMachine {
        let pm_state = InstallState::per_machine_state_path(install_root);
        let _ = fs::remove_file(&pm_state);
        if let Some(parent) = pm_state.parent() {
            let _ = fs::remove_dir(parent);
        }
    }

    // Honor explicit user opt-in to delete local Electron `userData` (chats & settings).
    let mut removed_user_data = false;
    if remove_user_data
        && let Some(data_dir) = user_data_dir
        && data_dir.is_dir()
    {
        ui.on_progress(ProgressEvent {
            phase: ProgressPhase::Staging,
            fraction: Some(0.93),
            message: "Removing user data...".to_string(),
            detail: None,
            transferred_bytes: None,
            total_bytes: None,
        });
        remove_dir_all_resilient(data_dir, &mut deferred_paths)?;
        removed_user_data = true;
    }

    // `updater.exe` may be the currently running process on Windows; defer removal on lock.
    let updater = updater_exe_path(install_root);
    if updater.exists() && fs::remove_file(&updater).is_err() {
        schedule_delete_on_reboot(&updater);
        deferred_paths.push(updater);
    }

    drop(_lock);
    // Only remove `install_root` if it is now completely empty so unrelated user files survive.
    let removed_root = fs::remove_dir(install_root).is_ok();
    if !removed_root && !deferred_paths.is_empty() {
        schedule_delete_on_reboot(install_root);
    }

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::Completed,
        fraction: Some(1.0),
        message: "Uninstall complete".to_string(),
        detail: None,
        transferred_bytes: None,
        total_bytes: None,
    });

    Ok(UninstallReport {
        removed_root,
        removed_user_data,
        deferred_paths,
    })
}

/// Best-effort cleanup of version directories older than `active_version` and `previous_version`,
/// plus any leftover `.old` root binaries. Acquires the activation lock for mutual exclusion so
/// concurrent promotions can never race with version deletion.
pub fn gc_stale_versions(install_root: &Path) {
    let Some(_lock) = ActivationLock::try_acquire(install_root) else {
        return;
    };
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

    use crate::staging::stage_version;

    use super::*;
    use crate::bundle::{LocalBundleSource, pack_directory};
    use crate::manifest::{generate_signing_keypair, sign_manifest};
    use crate::ui_contract::HeadlessUiHost;
    use crate::win_shell::NoopShellRegistrar;

    struct FailingShellRegistrar;
    impl ShellRegistrar for FailingShellRegistrar {
        fn register(&self, opts: &ShellRegistrationOptions) -> Result<()> {
            Err(InstallerError::io(
                &opts.install_root,
                std::io::Error::other("simulated shell registration failure"),
            ))
        }
        fn unregister(&self, _install_root: &Path, _scope: InstallScope) -> Result<()> {
            Ok(())
        }
    }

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
        let s1 = perform_fresh_install_with_shell(
            &install_root,
            InstallScope::PerUser,
            true,
            true,
            &m1,
            &pub_key,
            &b1,
            &ui,
            &NoopShellRegistrar,
        )
        .unwrap();
        assert_eq!(s1.active_version, "2.3.0");
        assert!(launcher_exe_path(&install_root).is_file());
        assert!(updater_exe_path(&install_root).is_file());

        let (m2, b2) = make_release("2.3.1", b"asar-2.3.1");
        stage_version(&install_root, &m2, &pub_key, &b2, &ui).unwrap();
        // Root binaries did not change between 2.3.0 and 2.3.1 -> apply works offline with None!
        let s2 = apply_staged_version_with_shell(
            &install_root,
            &m2,
            &pub_key,
            None,
            &ui,
            &NoopShellRegistrar,
        )
        .unwrap();
        assert_eq!(s2.active_version, "2.3.1");
        assert_eq!(s2.previous_version.as_deref(), Some("2.3.0"));
        assert!(s2.pending_verification);

        let (m3, b3) = make_release("2.3.2", b"asar-2.3.2");
        stage_version(&install_root, &m3, &pub_key, &b3, &ui).unwrap();
        apply_staged_version_with_shell(
            &install_root,
            &m3,
            &pub_key,
            Some(&b3),
            &ui,
            &NoopShellRegistrar,
        )
        .unwrap();

        // While activation lock is held, concurrent GC must not delete any version directory.
        {
            let _lock = ActivationLock::acquire(&install_root).unwrap();
            gc_stale_versions(&install_root);
            assert!(installed_version_dir(&install_root, "2.3.0").exists());
        }

        gc_stale_versions(&install_root);
        assert!(!installed_version_dir(&install_root, "2.3.0").exists());
        assert!(installed_version_dir(&install_root, "2.3.1").exists());
        assert!(installed_version_dir(&install_root, "2.3.2").exists());
    }

    #[test]
    fn fresh_install_rejects_manifest_missing_updater_or_launcher() {
        let dir = tempdir().unwrap();
        let install_root = dir.path().join("Cherry Studio");
        let (priv_key, pub_key) = generate_signing_keypair();
        let ui = HeadlessUiHost {
            quiet: true,
            ..Default::default()
        };
        let launcher_bin = dir.path().join("launcher.exe");
        fs::write(&launcher_bin, b"stub-only").unwrap();

        let src = dir.path().join("src");
        fs::create_dir_all(src.join("resources")).unwrap();
        fs::write(src.join("resources/app.asar"), b"asar").unwrap();
        let bundle = dir.path().join("missing-updater.csbundle");
        let mut manifest = pack_directory(
            &src,
            &bundle,
            "2.3.0",
            "x64",
            "latest",
            Some(&launcher_bin),
            None,
            3,
        )
        .unwrap();
        sign_manifest(&mut manifest, &priv_key, "k1").unwrap();
        let source = LocalBundleSource::open(&bundle).unwrap();

        let err = perform_fresh_install_with_shell(
            &install_root,
            InstallScope::PerUser,
            true,
            true,
            &manifest,
            &pub_key,
            &source,
            &ui,
            &NoopShellRegistrar,
        )
        .unwrap_err();
        assert!(matches!(err, InstallerError::InvalidManifest(_)));
        assert!(!install_root.exists());
    }

    #[test]
    fn migrates_flat_nsis_directory_in_place_and_restores_on_failure() {
        let dir = tempdir().unwrap();
        let install_root = dir.path().join("D_CherryStudio");
        fs::create_dir_all(install_root.join("resources")).unwrap();
        fs::write(install_root.join("Cherry Studio.exe"), b"old-nsis-electron").unwrap();
        fs::write(
            install_root.join("Uninstall Cherry Studio.exe"),
            b"old-nsis-uninstaller",
        )
        .unwrap();
        fs::write(install_root.join("resources/app.asar"), b"old-asar").unwrap();
        fs::write(install_root.join("my-custom-notes.txt"), b"keep-user-file").unwrap();
        fs::create_dir_all(install_root.join("user-plugins")).unwrap();
        fs::write(install_root.join("user-plugins/custom.txt"), b"keep-dir").unwrap();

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

        // Simulate failure during shell registration: original NSIS install must be restored intact.
        let failed = migrate_nsis_install_with_shell(
            &install_root,
            InstallScope::PerUser,
            &manifest,
            &pub_key,
            &source,
            &ui,
            &FailingShellRegistrar,
        );
        assert!(failed.is_err());
        assert_eq!(
            fs::read(install_root.join("Cherry Studio.exe")).unwrap(),
            b"old-nsis-electron"
        );
        assert_eq!(
            fs::read(install_root.join("resources/app.asar")).unwrap(),
            b"old-asar"
        );
        assert!(install_root.join("Uninstall Cherry Studio.exe").is_file());

        // Succeeding migration replaces flat layout cleanly.
        let state = migrate_nsis_install_with_shell(
            &install_root,
            InstallScope::PerUser,
            &manifest,
            &pub_key,
            &source,
            &ui,
            &NoopShellRegistrar,
        )
        .unwrap();
        assert_eq!(state.active_version, "2.3.0");
        assert_eq!(
            fs::read(launcher_exe_path(&install_root)).unwrap(),
            b"new-rust-stub"
        );
        assert!(!install_root.join("Uninstall Cherry Studio.exe").exists());
        assert_eq!(
            fs::read(installed_version_dir(&install_root, "2.3.0").join("resources/app.asar"))
                .unwrap(),
            b"new-asar"
        );
        // Unrelated user files and folders in a custom install directory MUST survive migration.
        assert_eq!(
            fs::read(install_root.join("my-custom-notes.txt")).unwrap(),
            b"keep-user-file"
        );
        assert_eq!(
            fs::read(install_root.join("user-plugins/custom.txt")).unwrap(),
            b"keep-dir"
        );
    }

    #[test]
    fn uninstall_honors_remove_user_data_flag() {
        let dir = tempdir().unwrap();
        let install_root = dir.path().join("Cherry Studio");
        let user_data = dir.path().join("AppData/CherryStudio");
        fs::create_dir_all(installed_version_dir(&install_root, "2.3.0")).unwrap();
        fs::create_dir_all(&user_data).unwrap();
        fs::write(user_data.join("chats.db"), b"precious-chats").unwrap();
        InstallState::new_initial("2.3.0", "latest", "x64", InstallScope::PerUser)
            .save_atomic(&install_root)
            .unwrap();

        // When remove_user_data = false, user data stays intact.
        let r1 = uninstall_installation_with_options(
            &install_root,
            false,
            Some(&user_data),
            &NoopShellRegistrar,
        )
        .unwrap();
        assert!(!r1.removed_user_data);
        assert!(user_data.join("chats.db").is_file());

        // Re-seed install and uninstall with remove_user_data = true -> user data is removed.
        fs::create_dir_all(installed_version_dir(&install_root, "2.3.0")).unwrap();
        InstallState::new_initial("2.3.0", "latest", "x64", InstallScope::PerUser)
            .save_atomic(&install_root)
            .unwrap();
        let r2 = uninstall_installation_with_options(
            &install_root,
            true,
            Some(&user_data),
            &NoopShellRegistrar,
        )
        .unwrap();
        assert!(r2.removed_user_data);
        assert!(!user_data.exists());
    }

    #[test]
    fn uninstall_requires_ownership_and_preserves_unrelated_files() {
        let dir = tempdir().unwrap();
        let unrelated = dir.path().join("NotCherry");
        fs::create_dir_all(&unrelated).unwrap();
        fs::write(unrelated.join("important.txt"), b"keep-me").unwrap();

        // Unowned directory without `state.json` must be rejected untouched.
        assert!(uninstall_installation_with_shell(&unrelated, false, &NoopShellRegistrar).is_err());
        assert!(unrelated.join("important.txt").is_file());

        // Owned directory removes only Cherry artifacts and preserves unrelated user files.
        let install_root = dir.path().join("Cherry Studio");
        fs::create_dir_all(installed_version_dir(&install_root, "2.3.0")).unwrap();
        fs::write(launcher_exe_path(&install_root), b"stub").unwrap();
        fs::write(updater_exe_path(&install_root), b"updater").unwrap();
        fs::write(install_root.join("user-notes.txt"), b"do-not-delete").unwrap();
        InstallState::new_initial("2.3.0", "latest", "x64", InstallScope::PerUser)
            .save_atomic(&install_root)
            .unwrap();

        let report =
            uninstall_installation_with_shell(&install_root, false, &NoopShellRegistrar).unwrap();
        assert!(!report.removed_root);
        assert!(!launcher_exe_path(&install_root).exists());
        assert!(!install_root.join(VERSIONS_DIR_NAME).exists());
        assert!(!install_root.join(STATE_FILE_NAME).exists());
        assert!(install_root.join("user-notes.txt").is_file());
    }

    #[test]
    fn reinstall_same_version_clears_readonly_files_and_upgrade_preserves_previous() {
        let dir = tempdir().unwrap();
        let install_root = dir.path().join("CustomCherry");
        let (priv_key, pub_key) = generate_signing_keypair();
        let ui = HeadlessUiHost {
            quiet: true,
            ..Default::default()
        };
        let stub = dir.path().join("stub.exe");
        let upd = dir.path().join("upd.exe");
        fs::write(&stub, b"stub-v1").unwrap();
        fs::write(&upd, b"upd-v1").unwrap();

        let src1 = dir.path().join("src-v1");
        fs::create_dir_all(src1.join("resources")).unwrap();
        fs::write(src1.join("Cherry Studio.exe"), b"electron-v1").unwrap();
        fs::write(src1.join("resources/app.asar"), b"asar-v1").unwrap();
        let bundle1 = dir.path().join("v1.csbundle");
        let mut m1 = pack_directory(
            &src1,
            &bundle1,
            "2.3.0",
            "x64",
            "latest",
            Some(&stub),
            Some(&upd),
            3,
        )
        .unwrap();
        sign_manifest(&mut m1, &priv_key, "k1").unwrap();
        let source1 = LocalBundleSource::open(&bundle1).unwrap();

        let s1 = perform_fresh_install_with_shell(
            &install_root,
            InstallScope::PerUser,
            true,
            true,
            &m1,
            &pub_key,
            &source1,
            &ui,
            &NoopShellRegistrar,
        )
        .unwrap();
        assert_eq!(s1.active_version, "2.3.0");
        assert_eq!(s1.previous_version, None);

        // Mark an installed file read-only, then re-run the exact same version installer.
        let asar_v1 = installed_version_dir(&install_root, "2.3.0").join("resources/app.asar");
        let mut perms = fs::metadata(&asar_v1).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&asar_v1, perms).unwrap();

        let s1_reinstall = perform_fresh_install_with_shell(
            &install_root,
            InstallScope::PerUser,
            true,
            true,
            &m1,
            &pub_key,
            &source1,
            &ui,
            &NoopShellRegistrar,
        )
        .unwrap();
        assert_eq!(s1_reinstall.active_version, "2.3.0");
        assert_eq!(s1_reinstall.previous_version, None);

        // Upgrading via offline Setup into the same directory preserves previous_version for rollback.
        let src2 = dir.path().join("src-v2");
        fs::create_dir_all(src2.join("resources")).unwrap();
        fs::write(src2.join("Cherry Studio.exe"), b"electron-v2").unwrap();
        fs::write(src2.join("resources/app.asar"), b"asar-v2").unwrap();
        let bundle2 = dir.path().join("v2.csbundle");
        let mut m2 = pack_directory(
            &src2,
            &bundle2,
            "2.3.1",
            "x64",
            "latest",
            Some(&stub),
            Some(&upd),
            3,
        )
        .unwrap();
        sign_manifest(&mut m2, &priv_key, "k1").unwrap();
        let source2 = LocalBundleSource::open(&bundle2).unwrap();

        let s2 = perform_fresh_install_with_shell(
            &install_root,
            InstallScope::PerUser,
            true,
            true,
            &m2,
            &pub_key,
            &source2,
            &ui,
            &NoopShellRegistrar,
        )
        .unwrap();
        assert_eq!(s2.active_version, "2.3.1");
        assert_eq!(s2.previous_version.as_deref(), Some("2.3.0"));
    }
}
