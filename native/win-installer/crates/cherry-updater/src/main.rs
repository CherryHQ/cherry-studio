#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::time::Duration;

use clap::{Parser, Subcommand};
use installer_core::bundle::{BundleSource, HttpBundleSource, LocalBundleSource};
use installer_core::manifest::ReleaseManifest;
use installer_core::staging::stage_version;
use installer_core::state::InstallScope;
use installer_core::switch::{
    apply_staged_version, gc_stale_versions, migrate_nsis_install, uninstall_installation,
};
use installer_core::ui_contract::{JsonProgressUiHost, ProgressEvent, ProgressPhase, UiHost};
use installer_core::win_shell::{
    is_directory_writable, launcher_exe_path, relaunch_elevated, wait_for_pid_exit,
};
use installer_ui::{
    NshUiHost, OperationKind, run_uninstall_flow, run_with_operation_progress,
};

#[derive(Parser, Debug)]
#[command(
    name = "cherry-updater",
    about = "Cherry Studio Windows incremental updater and uninstaller"
)]
struct Cli {
    #[command(subcommand)]
    command: CommandMode,
}

#[derive(Subcommand, Debug)]
enum CommandMode {
    /// Background-stage a target version using hardlink reuse and single-range bundle fetches.
    Stage {
        #[arg(long)]
        install_dir: PathBuf,
        #[arg(long)]
        manifest_file: Option<PathBuf>,
        #[arg(long)]
        manifest_url: Option<String>,
        #[arg(long)]
        bundle_file: Option<PathBuf>,
        #[arg(long)]
        bundle_url: Option<String>,
        #[arg(long)]
        public_key_b64: String,
        /// Emit machine-readable NDJSON progress lines to stdout for Electron `AppUpdaterService`.
        #[arg(long)]
        json_progress: bool,
    },

    /// Apply a staged version atomically and relaunch the stable stub launcher.
    Apply {
        #[arg(long)]
        install_dir: PathBuf,
        #[arg(long)]
        manifest_file: PathBuf,
        #[arg(long)]
        bundle_file: Option<PathBuf>,
        #[arg(long)]
        bundle_url: Option<String>,
        #[arg(long)]
        public_key_b64: String,
        /// Wait for the exiting Electron main process PID before activating files.
        #[arg(long)]
        wait_pid: Option<u32>,
        #[arg(long)]
        silent: bool,
        #[arg(long)]
        no_relaunch: bool,
    },

    /// Convert an existing flat NSIS install directory in place to the versioned stub layout.
    MigrateNsis {
        #[arg(long)]
        install_dir: PathBuf,
        #[arg(long)]
        manifest_file: PathBuf,
        #[arg(long)]
        bundle_file: PathBuf,
        #[arg(long)]
        public_key_b64: String,
        #[arg(long)]
        per_machine: bool,
        #[arg(long)]
        silent: bool,
    },

    /// Uninstall Cherry Studio and clean up Windows Shell entries.
    Uninstall {
        #[arg(long)]
        install_dir: PathBuf,
        #[arg(long)]
        silent: bool,
        #[arg(long)]
        remove_user_data: bool,
    },

    /// Garbage-collect stale version directories older than active/previous.
    Gc {
        #[arg(long)]
        install_dir: PathBuf,
    },
}

fn load_manifest(
    file: Option<&Path>,
    url: Option<&str>,
) -> installer_core::error::Result<ReleaseManifest> {
    if let Some(p) = file {
        let raw = fs::read_to_string(p)?;
        return Ok(serde_json::from_str(&raw)?);
    }
    if let Some(u) = url {
        let body = ureq::get(u)
            .set("User-Agent", "CherryStudio-Updater/0.1")
            .call()
            .map_err(|e| installer_core::error::InstallerError::Http {
                url: u.to_string(),
                message: e.to_string(),
            })?
            .into_string()?;
        return Ok(serde_json::from_str(&body)?);
    }
    Err(installer_core::error::InstallerError::InvalidManifest(
        "either --manifest-file or --manifest-url is required".into(),
    ))
}

fn open_optional_source(
    bundle_file: Option<&Path>,
    bundle_url: Option<&str>,
) -> installer_core::error::Result<Option<Box<dyn BundleSource>>> {
    if let Some(p) = bundle_file {
        return Ok(Some(Box::new(LocalBundleSource::open(p)?)));
    }
    if let Some(u) = bundle_url {
        return Ok(Some(Box::new(HttpBundleSource::new(
            u,
            "CherryStudio-Updater/0.1",
        ))));
    }
    Ok(None)
}

fn ensure_writable_or_elevate(install_dir: &Path) -> bool {
    if is_directory_writable(install_dir) {
        return true;
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    relaunch_elevated(&args).is_ok()
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        CommandMode::Stage {
            install_dir,
            manifest_file,
            manifest_url,
            bundle_file,
            bundle_url,
            public_key_b64,
            json_progress,
        } => {
            let json_ui = JsonProgressUiHost;
            let nsh_ui = NshUiHost::new(true);
            let ui: &dyn UiHost = if json_progress { &json_ui } else { &nsh_ui };
            let res = (|| {
                let manifest = load_manifest(manifest_file.as_deref(), manifest_url.as_deref())?;
                let source = open_optional_source(bundle_file.as_deref(), bundle_url.as_deref())?
                    .ok_or_else(|| {
                        installer_core::error::InstallerError::InvalidBundle(
                            "either --bundle-file or --bundle-url is required".into(),
                        )
                    })?;
                stage_version(&install_dir, &manifest, &public_key_b64, source.as_ref(), ui)
            })();
            match res {
                Ok(report) => {
                    if !json_progress {
                        println!(
                            "Staged {} (reused {} files, downloaded {} files)",
                            report.version, report.reused_files, report.downloaded_files
                        );
                    }
                    ExitCode::SUCCESS
                }
                Err(err) => {
                    ui.show_error("Update Stage Failed", &err.to_string());
                    ExitCode::FAILURE
                }
            }
        }

        CommandMode::Apply {
            install_dir,
            manifest_file,
            bundle_file,
            bundle_url,
            public_key_b64,
            wait_pid,
            silent,
            no_relaunch,
        } => {
            if !is_directory_writable(&install_dir) {
                if ensure_writable_or_elevate(&install_dir) {
                    return ExitCode::SUCCESS;
                }
                return ExitCode::FAILURE;
            }
            let manifest_version = load_manifest(Some(&manifest_file), None)
                .ok()
                .map(|m| m.version);
            let install_dir_for_launch = install_dir.clone();
            let res = run_with_operation_progress(
                OperationKind::Update,
                manifest_version,
                silent,
                move |ui| {
                    if let Some(pid) = wait_pid {
                        ui.on_progress(ProgressEvent {
                            phase: ProgressPhase::WaitingForExit,
                            fraction: None,
                            message: "Waiting for Cherry Studio to close...".to_string(),
                            detail: None,
                            transferred_bytes: None,
                            total_bytes: None,
                        });
                        // Wait up to 35s (> Electron's 30s SHUTDOWN_TIMEOUT_MS) and abort if still alive.
                        if !wait_for_pid_exit(pid, Duration::from_secs(35)) {
                            return Err(installer_core::error::InstallerError::RawIo(
                                std::io::Error::other(format!(
                                    "timed out waiting for Cherry Studio process {pid} to exit"
                                )),
                            ));
                        }
                    }
                    let manifest = load_manifest(Some(&manifest_file), None)?;
                    let source =
                        open_optional_source(bundle_file.as_deref(), bundle_url.as_deref())?;
                    let state = apply_staged_version(
                        &install_dir,
                        &manifest,
                        &public_key_b64,
                        source.as_deref(),
                        ui,
                    )?;
                    if !no_relaunch {
                        let _ = Command::new(launcher_exe_path(&install_dir_for_launch)).spawn();
                    }
                    Ok(state)
                },
            );
            match res {
                Ok(_) => ExitCode::SUCCESS,
                Err(_) => ExitCode::FAILURE,
            }
        }

        CommandMode::MigrateNsis {
            install_dir,
            manifest_file,
            bundle_file,
            public_key_b64,
            per_machine,
            silent,
        } => {
            let scope = if per_machine {
                InstallScope::PerMachine
            } else {
                InstallScope::PerUser
            };
            let manifest_version = load_manifest(Some(&manifest_file), None)
                .ok()
                .map(|m| m.version);
            let res = run_with_operation_progress(
                OperationKind::Migrate,
                manifest_version,
                silent,
                move |ui| {
                    let manifest = load_manifest(Some(&manifest_file), None)?;
                    let source = LocalBundleSource::open(&bundle_file)?;
                    migrate_nsis_install(
                        &install_dir,
                        scope,
                        &manifest,
                        &public_key_b64,
                        &source,
                        ui,
                    )
                },
            );
            match res {
                Ok(_) => ExitCode::SUCCESS,
                Err(_) => ExitCode::FAILURE,
            }
        }

        CommandMode::Uninstall {
            install_dir,
            silent,
            remove_user_data,
        } => {
            let root_for_worker = install_dir.clone();
            match run_uninstall_flow(install_dir, silent, move |choice, _ui| {
                if !choice.confirmed {
                    return Ok(());
                }
                let delete_data = remove_user_data || choice.remove_user_data;
                if !is_directory_writable(&root_for_worker) {
                    let mut args = vec![
                        "uninstall".to_string(),
                        "--silent".to_string(),
                        "--install-dir".to_string(),
                        root_for_worker.to_string_lossy().into_owned(),
                    ];
                    if delete_data {
                        args.push("--remove-user-data".to_string());
                    }
                    return relaunch_elevated(&args);
                }
                uninstall_installation(&root_for_worker, delete_data)?;
                Ok(())
            }) {
                Ok(()) => ExitCode::SUCCESS,
                Err(err) => {
                    NshUiHost::new(true).show_error("Uninstall Failed", &err.to_string());
                    ExitCode::FAILURE
                }
            }
        }

        CommandMode::Gc { install_dir } => {
            gc_stale_versions(&install_dir);
            ExitCode::SUCCESS
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use installer_core::win_shell::format_uninstall_command;

    fn split_win_cmdline(cmd: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut cur = String::new();
        let mut in_quotes = false;
        for ch in cmd.chars() {
            match ch {
                '"' => in_quotes = !in_quotes,
                ' ' if !in_quotes => {
                    if !cur.is_empty() {
                        out.push(std::mem::take(&mut cur));
                    }
                }
                _ => cur.push(ch),
            }
        }
        if !cur.is_empty() {
            out.push(cur);
        }
        out
    }

    #[test]
    fn registered_windows_uninstall_commands_parse_through_real_cli() {
        let updater = PathBuf::from(r"C:\Users\Alice\AppData\Local\Programs\Cherry Studio\updater.exe");
        let root = PathBuf::from(r"C:\Users\Alice\AppData\Local\Programs\Cherry Studio");

        for (silent_flag, expected_silent) in [(false, false), (true, true)] {
            let cmd = format_uninstall_command(&updater, &root, silent_flag);
            let argv = split_win_cmdline(&cmd);
            let parsed = Cli::try_parse_from(argv).expect("registered UninstallString must parse");
            match parsed.command {
                CommandMode::Uninstall {
                    install_dir,
                    silent,
                    ..
                } => {
                    assert_eq!(install_dir, root);
                    assert_eq!(silent, expected_silent);
                }
                other => panic!("expected Uninstall subcommand, got {other:?}"),
            }
        }
    }
}
