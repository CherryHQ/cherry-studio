#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

use std::env;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::time::{Duration, Instant};

use installer_core::staging::installed_version_dir;
use installer_core::state::{CrashDecision, InstallState};
use installer_core::switch::{gc_stale_versions, is_activation_locked};
use installer_core::{
    ENV_INSTALL_DIR, ENV_LAUNCHER_EXE, ENV_STATE_FILE, ENV_UPDATER_PUBLIC_KEY, LAUNCHER_EXE_NAME,
};

/// Trusted release verification public key baked into the launcher stub at CI build time
/// and forwarded to Electron via `CHERRY_WIN_UPDATER_PUBLIC_KEY`.
const BUILTIN_PUBLIC_KEY_B64: Option<&str> = option_env!("CHERRY_INSTALLER_PUBLIC_KEY_B64");

const EARLY_CRASH_WINDOW: Duration = Duration::from_secs(10);
const SUPERVISION_POLL_INTERVAL: Duration = Duration::from_millis(200);
const ACTIVATION_WAIT_TIMEOUT: Duration = Duration::from_secs(15);
const ACTIVATION_WAIT_POLL_INTERVAL: Duration = Duration::from_millis(100);

/// If `updater.exe apply` is mid-activation (holding `.activation.lock`), wait briefly for it to
/// finish so an impatient user clicking the Desktop/Start Menu shortcut launches the new version
/// instead of racing ahead with the previous version.
fn wait_for_activation_unlock(install_root: &Path, timeout: Duration) {
    let start = Instant::now();
    while is_activation_locked(install_root) && start.elapsed() < timeout {
        std::thread::sleep(ACTIVATION_WAIT_POLL_INTERVAL);
    }
}

fn resolve_install_root() -> Option<PathBuf> {
    let exe = env::current_exe().ok()?;
    exe.parent().map(PathBuf::from)
}

fn spawn_version(
    install_root: &Path,
    version: &str,
    args: &[String],
) -> std::io::Result<std::process::Child> {
    let target_exe = installed_version_dir(install_root, version).join(LAUNCHER_EXE_NAME);
    let launcher_exe = install_root.join(LAUNCHER_EXE_NAME);
    let state_file = InstallState::resolve_writable_path(install_root);
    let mut cmd = Command::new(&target_exe);
    cmd.args(args)
        .env(ENV_LAUNCHER_EXE, &launcher_exe)
        .env(ENV_INSTALL_DIR, install_root)
        .env(ENV_STATE_FILE, &state_file);
    if env::var_os(ENV_UPDATER_PUBLIC_KEY).is_none()
        && let Some(key) = BUILTIN_PUBLIC_KEY_B64.map(str::trim).filter(|k| !k.is_empty())
    {
        cmd.env(ENV_UPDATER_PUBLIC_KEY, key);
    }
    cmd.spawn()
}

/// Record a failed launch attempt into `state.json` for BOTH `KeepCurrent` and `RolledBack`
/// decisions so consecutive spawn failures persist across restarts and trigger rollback.
fn record_and_persist_crash(install_root: &Path, state: &mut InstallState) -> CrashDecision {
    let decision = state.record_early_crash();
    let _ = state.save_atomic(install_root);
    decision
}

fn main() -> ExitCode {
    let Some(install_root) = resolve_install_root() else {
        return ExitCode::from(1);
    };

    wait_for_activation_unlock(&install_root, ACTIVATION_WAIT_TIMEOUT);

    // Clean up version directories older than active/previous on normal launch.
    gc_stale_versions(&install_root);

    let mut state = match InstallState::load(&install_root) {
        Ok(s) => s,
        Err(_) => return ExitCode::from(2),
    };

    let forwarded_args: Vec<String> = env::args().skip(1).collect();

    loop {
        let active_version = state.active_version.clone();
        let started = Instant::now();
        let mut child = match spawn_version(&install_root, &active_version, &forwarded_args) {
            Ok(c) => c,
            Err(_) => {
                if let CrashDecision::RolledBack { .. } =
                    record_and_persist_crash(&install_root, &mut state)
                {
                    continue;
                }
                return ExitCode::from(3);
            }
        };

        // Fast path: already-verified version needs no supervision; exit immediately so the stub
        // adds zero resident memory overhead during normal app execution.
        if !state.pending_verification {
            return ExitCode::SUCCESS;
        }

        // Bounded supervision for a freshly activated version: watch only up to `EARLY_CRASH_WINDOW`
        // (or until Electron confirms boot in `state.json`), then release the stub promptly.
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    if status.success() || started.elapsed() >= EARLY_CRASH_WINDOW {
                        return ExitCode::SUCCESS;
                    }
                    // Reload state in case Electron already confirmed boot before exiting.
                    if let Ok(latest) = InstallState::load(&install_root) {
                        state = latest;
                    }
                    match record_and_persist_crash(&install_root, &mut state) {
                        CrashDecision::RolledBack { .. } => break,
                        CrashDecision::KeepCurrent { .. } => return ExitCode::from(4),
                    }
                }
                Ok(None) => {
                    if started.elapsed() >= EARLY_CRASH_WINDOW {
                        return ExitCode::SUCCESS;
                    }
                    if let Ok(latest) = InstallState::load(&install_root)
                        && !latest.pending_verification
                    {
                        return ExitCode::SUCCESS;
                    }
                    std::thread::sleep(SUPERVISION_POLL_INTERVAL);
                }
                Err(_) => return ExitCode::SUCCESS,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;
    use installer_core::state::InstallScope;

    #[test]
    fn persists_first_spawn_failure_so_second_failure_rolls_back() {
        let dir = tempdir().unwrap();
        let mut state = InstallState::new_initial("2.3.0", "latest", "x64", InstallScope::PerUser);
        state.activate_version("2.3.1");
        state.save_atomic(dir.path()).unwrap();

        let first = record_and_persist_crash(dir.path(), &mut state);
        assert_eq!(first, CrashDecision::KeepCurrent { boot_failures: 1 });

        let mut reloaded = InstallState::load(dir.path()).unwrap();
        assert_eq!(reloaded.boot_failures, 1);

        let second = record_and_persist_crash(dir.path(), &mut reloaded);
        assert_eq!(
            second,
            CrashDecision::RolledBack {
                from: "2.3.1".to_string(),
                to: "2.3.0".to_string(),
            }
        );
        let final_state = InstallState::load(dir.path()).unwrap();
        assert_eq!(final_state.active_version, "2.3.0");
        assert!(!final_state.pending_verification);
    }

    #[test]
    fn waits_for_activation_lock_to_clear_before_proceeding() {
        let dir = tempdir().unwrap();
        let lock = dir.path().join(".activation.lock");
        std::fs::write(&lock, "pid=999").unwrap();

        let lock_to_clear = lock.clone();
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(180));
            let _ = std::fs::remove_file(lock_to_clear);
        });

        let started = Instant::now();
        wait_for_activation_unlock(dir.path(), Duration::from_secs(3));
        releaser.join().unwrap();

        assert!(!is_activation_locked(dir.path()));
        assert!(started.elapsed() >= Duration::from_millis(150));
    }
}
