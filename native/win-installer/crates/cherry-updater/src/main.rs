#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::time::Duration;

use clap::{Parser, Subcommand};
use installer_core::bundle::{BundleSource, HttpBundleSource, LocalBundleSource};
use installer_core::manifest::ReleaseManifest;
use installer_core::staging::stage_version;
use installer_core::state::{InstallScope, InstallState};
use installer_core::switch::{apply_staged_version, gc_stale_versions, migrate_nsis_install};
use installer_core::ui_contract::{JsonProgressUiHost, ProgressEvent, ProgressPhase, UiHost};
use installer_core::win_shell::{
    is_directory_writable, launcher_exe_path, relaunch_elevated, unregister_windows_shell,
    wait_for_pid_exit,
};
use installer_ui::{NshUiHost, run_with_progress_window};

#[derive(Parser)]
#[command(
    name = "cherry-updater",
    about = "Cherry Studio Windows incremental updater and uninstaller"
)]
struct Cli {
    #[command(subcommand)]
    command: CommandMode,
}

#[derive(Subcommand)]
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

fn open_source(
    bundle_file: Option<&Path>,
    bundle_url: Option<&str>,
) -> installer_core::error::Result<Box<dyn BundleSource>> {
    if let Some(p) = bundle_file {
        return Ok(Box::new(LocalBundleSource::open(p)?));
    }
    if let Some(u) = bundle_url {
        return Ok(Box::new(HttpBundleSource::new(
            u,
            "CherryStudio-Updater/0.1",
        )));
    }
    Err(installer_core::error::InstallerError::InvalidBundle(
        "either --bundle-file or --bundle-url is required".into(),
    ))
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
                let source = open_source(bundle_file.as_deref(), bundle_url.as_deref())?;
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
            let install_dir_for_launch = install_dir.clone();
            let res = run_with_progress_window("Updating Cherry Studio", silent, move |ui| {
                if let Some(pid) = wait_pid {
                    ui.on_progress(ProgressEvent {
                        phase: ProgressPhase::WaitingForExit,
                        fraction: None,
                        message: "Waiting for Cherry Studio to close...".to_string(),
                        detail: None,
                        transferred_bytes: None,
                        total_bytes: None,
                    });
                    let _ = wait_for_pid_exit(pid, Duration::from_secs(15));
                }
                let manifest = load_manifest(Some(&manifest_file), None)?;
                let source = open_source(bundle_file.as_deref(), bundle_url.as_deref())?;
                apply_staged_version(&install_dir, &manifest, &public_key_b64, source.as_ref(), ui)
            });
            match res {
                Ok(_) => {
                    if !no_relaunch {
                        let stub = launcher_exe_path(&install_dir_for_launch);
                        let _ = Command::new(stub).spawn();
                    }
                    ExitCode::SUCCESS
                }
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
            let res = run_with_progress_window("Updating Cherry Studio", silent, move |ui| {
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
            });
            match res {
                Ok(_) => ExitCode::SUCCESS,
                Err(_) => ExitCode::FAILURE,
            }
        }

        CommandMode::Uninstall {
            install_dir,
            silent,
        } => {
            let ui = NshUiHost::new(silent);
            let choice = match ui.prompt_uninstall(&install_dir) {
                Ok(c) if c.confirmed => c,
                _ => return ExitCode::SUCCESS,
            };
            let scope = InstallState::load(&install_dir)
                .map(|s| s.install_scope)
                .unwrap_or(InstallScope::PerUser);
            let _ = unregister_windows_shell(&install_dir, scope);
            let _ = choice.remove_user_data;
            let _ = fs::remove_dir_all(&install_dir);
            ExitCode::SUCCESS
        }

        CommandMode::Gc { install_dir } => {
            gc_stale_versions(&install_dir);
            ExitCode::SUCCESS
        }
    }
}
