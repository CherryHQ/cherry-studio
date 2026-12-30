#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::time::Duration;

use clap::{Parser, Subcommand};
use installer_core::bundle::{
    BundleSource, HttpBundleSource, LocalBundleSource, open_embedded_payload,
};
use installer_core::error::InstallerError;
use installer_core::manifest::ReleaseManifest;
use installer_core::pubkey_slot::{PUBKEY_SLOT_LEN, PUBKEY_SLOT_TEMPLATE, read_embedded_public_key};
use installer_core::staging::stage_version;
use installer_core::state::InstallScope;
use installer_core::switch::{
    apply_staged_version, gc_stale_versions, migrate_nsis_install,
    migrate_nsis_install_with_shortcuts, perform_fresh_install, uninstall_installation_with_ui,
};
use installer_core::ui_contract::{
    InstallChoice, InstallDefaults, JsonProgressUiHost, ProgressEvent, ProgressPhase, UiHost,
};
use installer_core::win_shell::{
    default_install_dir, detect_existing_installation, is_directory_writable,
    is_legacy_nsis_install, launcher_exe_path, relaunch_elevated, wait_for_pid_exit,
};
use installer_ui::{
    NshUiHost, OperationKind, run_setup_wizard_with_version, run_uninstall_flow,
    run_with_operation_progress,
};

/// Trusted release verification public key stamped into this binary by `cherry-packager stamp-key`
/// right before Authenticode signing, keeping precompiled binaries 100% key-independent.
#[used]
static EMBEDDED_PUBLIC_KEY_SLOT: [u8; PUBKEY_SLOT_LEN] = PUBKEY_SLOT_TEMPLATE;

/// Legacy compile-time fallback for direct `cargo build` with `CHERRY_INSTALLER_PUBLIC_KEY_B64`.
const BUILTIN_PUBLIC_KEY_B64: Option<&str> = option_env!("CHERRY_INSTALLER_PUBLIC_KEY_B64");

#[derive(Parser, Debug)]
#[command(
    name = "cherry-updater",
    about = "Cherry Studio unified Windows installer, incremental updater, and uninstaller"
)]
struct Cli {
    /// Subcommand for update, NSIS migration, uninstall, or GC. When omitted, runs Setup mode.
    #[command(subcommand)]
    command: Option<CommandMode>,

    /// Setup mode: custom installation directory (overrides `%LOCALAPPDATA%\Programs\Cherry Studio`).
    #[arg(long)]
    install_dir: Option<PathBuf>,

    /// Setup mode: install for all users (Program Files + HKLM; requests UAC elevation when needed).
    #[arg(long)]
    per_machine: bool,

    /// Setup mode: run non-interactively without displaying the native install wizard.
    #[arg(long)]
    silent: bool,

    /// Setup mode: skip creating a Desktop shortcut.
    #[arg(long)]
    no_desktop_shortcut: bool,

    /// Setup mode: skip creating a Start Menu shortcut.
    #[arg(long)]
    no_start_menu_shortcut: bool,

    /// Setup mode: skip launching Cherry Studio after installation completes.
    #[arg(long)]
    no_launch: bool,

    /// Setup mode: manifest URL for thin online installer (ignored when offline payload is embedded).
    #[arg(long)]
    manifest_url: Option<String>,

    /// Setup mode: bundle URL for thin online installer (ignored when offline payload is embedded).
    #[arg(long)]
    bundle_url: Option<String>,

    /// Setup mode: override Ed25519 public key (base64) for dev/testing (defaults to build-time key).
    #[arg(long)]
    public_key_b64: Option<String>,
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

/// Translate legacy NSIS flags (`/S`, `/D=<path>`, `/allusers`, `/currentuser`) into clap flags
/// when invoked in Setup mode so automated scripts and E2E regression tests work seamlessly.
fn preprocess_nsis_args<I, S>(raw: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let items: Vec<String> = raw.into_iter().map(Into::into).collect();
    if let Some(first) = items.get(1)
        && matches!(
            first.as_str(),
            "stage" | "apply" | "migrate-nsis" | "uninstall" | "gc"
        )
    {
        return items;
    }

    let mut out = Vec::with_capacity(items.len());
    let mut idx = 0;
    while idx < items.len() {
        let arg = &items[idx];
        if idx == 0 {
            out.push(arg.clone());
            idx += 1;
            continue;
        }
        if arg.eq_ignore_ascii_case("/S") {
            out.push("--silent".to_string());
            idx += 1;
            continue;
        }
        if arg.eq_ignore_ascii_case("/allusers") {
            out.push("--per-machine".to_string());
            idx += 1;
            continue;
        }
        if arg.eq_ignore_ascii_case("/currentuser") {
            idx += 1;
            continue;
        }
        if let Some(dir) = arg.strip_prefix("/D=").or_else(|| arg.strip_prefix("/d=")) {
            let mut full = dir.to_string();
            for rest in &items[idx + 1..] {
                full.push(' ');
                full.push_str(rest);
            }
            out.push("--install-dir".to_string());
            out.push(full.trim().to_string());
            break;
        }
        out.push(arg.clone());
        idx += 1;
    }
    out
}

fn resolve_public_key(cli_key: Option<&str>) -> installer_core::error::Result<String> {
    if let Some(key) = cli_key.map(str::trim).filter(|k| !k.is_empty()) {
        return Ok(key.to_string());
    }
    if let Some(key) = read_embedded_public_key(&EMBEDDED_PUBLIC_KEY_SLOT) {
        return Ok(key);
    }
    if let Some(key) = BUILTIN_PUBLIC_KEY_B64
        .map(str::trim)
        .filter(|k| !k.is_empty())
    {
        return Ok(key.to_string());
    }
    Err(InstallerError::SignatureInvalid(
        "no Ed25519 manifest public key configured (pass --public-key-b64, stamp via cherry-packager stamp-key, or build with CHERRY_INSTALLER_PUBLIC_KEY_B64)".into(),
    ))
}

fn execute_install_choice(
    choice: InstallChoice,
    manifest_url: Option<String>,
    bundle_url: Option<String>,
    cli_public_key: Option<String>,
    ui: &NshUiHost,
) -> installer_core::error::Result<()> {
    let public_key_b64 = resolve_public_key(cli_public_key.as_deref())?;

    // Request UAC elevation only when the chosen target directory is not writable by current user.
    if !is_directory_writable(&choice.install_dir) {
        let mut args = vec![
            "--install-dir".to_string(),
            choice.install_dir.to_string_lossy().into_owned(),
            "--silent".to_string(),
        ];
        if let Some(ref key) = cli_public_key {
            args.push("--public-key-b64".to_string());
            args.push(key.clone());
        }
        if choice.scope == InstallScope::PerMachine {
            args.push("--per-machine".to_string());
        }
        if !choice.create_desktop_shortcut {
            args.push("--no-desktop-shortcut".to_string());
        }
        if !choice.create_start_menu_shortcut {
            args.push("--no-start-menu-shortcut".to_string());
        }
        if !choice.launch_after_install {
            args.push("--no-launch".to_string());
        }
        if let Some(ref u) = manifest_url {
            args.push("--manifest-url".to_string());
            args.push(u.clone());
        }
        if let Some(ref u) = bundle_url {
            args.push("--bundle-url".to_string());
            args.push(u.clone());
        }
        return relaunch_elevated(&args);
    }

    let exe = std::env::current_exe()?;
    let (manifest, source): (ReleaseManifest, Box<dyn BundleSource>) =
        if let Some(embedded) = open_embedded_payload(&exe)? {
            (embedded.manifest, Box::new(embedded.bundle))
        } else {
            let m_url = manifest_url.as_deref().ok_or_else(|| {
                InstallerError::InvalidManifest("online setup requires --manifest-url".into())
            })?;
            let b_url = bundle_url.as_deref().ok_or_else(|| {
                InstallerError::InvalidBundle("online setup requires --bundle-url".into())
            })?;
            let body = ureq::get(m_url)
                .set("User-Agent", "CherryStudio-Setup/0.1")
                .call()
                .map_err(|e| InstallerError::Http {
                    url: m_url.to_string(),
                    message: e.to_string(),
                })?
                .into_string()?;
            let manifest: ReleaseManifest = serde_json::from_str(&body)?;
            (
                manifest,
                Box::new(HttpBundleSource::new(b_url, "CherryStudio-Setup/0.1")),
            )
        };

    if is_legacy_nsis_install(&choice.install_dir) {
        migrate_nsis_install_with_shortcuts(
            &choice.install_dir,
            choice.scope,
            choice.create_desktop_shortcut,
            choice.create_start_menu_shortcut,
            &manifest,
            &public_key_b64,
            source.as_ref(),
            ui,
        )?;
    } else {
        perform_fresh_install(
            &choice.install_dir,
            choice.scope,
            choice.create_desktop_shortcut,
            choice.create_start_menu_shortcut,
            &manifest,
            &public_key_b64,
            source.as_ref(),
            ui,
        )?;
    }

    if choice.launch_after_install {
        let _ = Command::new(launcher_exe_path(&choice.install_dir)).spawn();
    }
    Ok(())
}

fn run_setup_mode(cli: Cli) -> ExitCode {
    let detected = if cli.install_dir.is_none() {
        detect_existing_installation(if cli.per_machine {
            Some(InstallScope::PerMachine)
        } else {
            None
        })
    } else {
        None
    };

    let default_scope = if cli.per_machine {
        InstallScope::PerMachine
    } else if let Some(ref existing) = detected {
        existing.scope
    } else {
        InstallScope::PerUser
    };
    let install_dir = cli
        .install_dir
        .clone()
        .or_else(|| detected.map(|d| d.install_dir))
        .unwrap_or_else(|| default_install_dir(default_scope));

    let defaults = InstallDefaults {
        install_dir,
        scope: default_scope,
        create_desktop_shortcut: !cli.no_desktop_shortcut,
        create_start_menu_shortcut: !cli.no_start_menu_shortcut,
        launch_after_install: !cli.no_launch,
    };

    let embedded_version = std::env::current_exe()
        .ok()
        .and_then(|exe| open_embedded_payload(&exe).ok().flatten())
        .map(|p| p.manifest.version);

    let manifest_url = cli.manifest_url.clone();
    let bundle_url = cli.bundle_url.clone();
    let cli_public_key = cli.public_key_b64.clone();

    match run_setup_wizard_with_version(defaults, embedded_version, cli.silent, move |choice, ui| {
        execute_install_choice(choice, manifest_url, bundle_url, cli_public_key, ui)
    }) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            NshUiHost::new(true).show_error("Installation Failed", &err.to_string());
            ExitCode::FAILURE
        }
    }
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
            .map_err(|e| InstallerError::Http {
                url: u.to_string(),
                message: e.to_string(),
            })?
            .into_string()?;
        return Ok(serde_json::from_str(&body)?);
    }
    Err(InstallerError::InvalidManifest(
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
    let normalized = preprocess_nsis_args(std::env::args());
    let cli = Cli::parse_from(normalized);
    let Some(command) = cli.command else {
        return run_setup_mode(cli);
    };

    match command {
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
                        InstallerError::InvalidBundle(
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
            match run_uninstall_flow(install_dir, silent, move |choice, ui| {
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
                uninstall_installation_with_ui(&root_for_worker, delete_data, ui)?;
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
    fn accepts_double_click_launch_with_zero_cli_arguments() {
        let parsed = Cli::try_parse_from(["Cherry-Studio-setup.exe"])
            .expect("setup executable must parse cleanly when launched from Explorer with no args");
        assert!(parsed.command.is_none());
        assert!(parsed.public_key_b64.is_none());
        assert!(!parsed.silent);
        assert!(!parsed.per_machine);
    }

    #[test]
    fn translates_nsis_silent_and_directory_arguments() {
        let normalized = preprocess_nsis_args([
            "Cherry-Studio-2.3.0-win-x64-setup.exe",
            "/S",
            "/D=C:\\Program Files\\Cherry",
            "Studio",
        ]);
        let parsed = Cli::try_parse_from(normalized).expect("NSIS /S /D= args must parse");
        assert!(parsed.command.is_none());
        assert!(parsed.silent);
        assert_eq!(
            parsed.install_dir,
            Some(PathBuf::from(r"C:\Program Files\Cherry Studio"))
        );
    }

    #[test]
    fn registered_windows_uninstall_commands_parse_through_real_cli() {
        let updater =
            PathBuf::from(r"C:\Users\Alice\AppData\Local\Programs\Cherry Studio\updater.exe");
        let root = PathBuf::from(r"C:\Users\Alice\AppData\Local\Programs\Cherry Studio");

        for (silent_flag, expected_silent) in [(false, false), (true, true)] {
            let cmd = format_uninstall_command(&updater, &root, silent_flag);
            let argv = split_win_cmdline(&cmd);
            let parsed = Cli::try_parse_from(argv).expect("registered UninstallString must parse");
            match parsed.command {
                Some(CommandMode::Uninstall {
                    install_dir,
                    silent,
                    ..
                }) => {
                    assert_eq!(install_dir, root);
                    assert_eq!(silent, expected_silent);
                }
                other => panic!("expected Uninstall subcommand, got {other:?}"),
            }
        }
    }
}
