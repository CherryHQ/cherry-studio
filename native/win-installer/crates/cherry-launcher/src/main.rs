#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

use std::env;
use std::path::PathBuf;
use std::process::{Command, ExitCode};
use std::time::{Duration, Instant};

use installer_core::staging::installed_version_dir;
use installer_core::state::{CrashDecision, InstallState};
use installer_core::switch::gc_stale_versions;
use installer_core::{ENV_INSTALL_DIR, ENV_LAUNCHER_EXE, LAUNCHER_EXE_NAME};

const EARLY_CRASH_WINDOW: Duration = Duration::from_secs(10);

fn resolve_install_root() -> Option<PathBuf> {
    let exe = env::current_exe().ok()?;
    exe.parent().map(PathBuf::from)
}

fn spawn_version(install_root: &PathBuf, version: &str, args: &[String]) -> std::io::Result<std::process::Child> {
    let target_exe = installed_version_dir(install_root, version).join(LAUNCHER_EXE_NAME);
    let launcher_exe = install_root.join(LAUNCHER_EXE_NAME);
    let mut cmd = Command::new(&target_exe);
    cmd.args(args)
        .env(ENV_LAUNCHER_EXE, &launcher_exe)
        .env(ENV_INSTALL_DIR, install_root);
    cmd.spawn()
}

fn main() -> ExitCode {
    let Some(install_root) = resolve_install_root() else {
        return ExitCode::from(1);
    };

    // Clean up version directories older than active/previous asynchronously on normal launch.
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
                if let CrashDecision::RolledBack { .. } = state.record_early_crash() {
                    let _ = state.save_atomic(&install_root);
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

        // Supervision path for a freshly activated version: watch the startup window and
        // automatically roll back to `previous_version` after repeated early crashes.
        match child.wait() {
            Ok(status) if status.success() => return ExitCode::SUCCESS,
            Ok(_) if started.elapsed() >= EARLY_CRASH_WINDOW => return ExitCode::SUCCESS,
            Ok(_) | Err(_) => {
                // Reload state in case Electron already confirmed `WhenReady`.
                if let Ok(latest) = InstallState::load(&install_root) {
                    state = latest;
                }
                match state.record_early_crash() {
                    CrashDecision::RolledBack { .. } => {
                        let _ = state.save_atomic(&install_root);
                        continue;
                    }
                    CrashDecision::KeepCurrent { .. } => {
                        let _ = state.save_atomic(&install_root);
                        return ExitCode::from(4);
                    }
                }
            }
        }
    }
}
