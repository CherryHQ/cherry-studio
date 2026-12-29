#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

use std::path::PathBuf;
use std::process::{Command, ExitCode};

use clap::Parser;
use installer_core::bundle::{BundleSource, HttpBundleSource, open_embedded_payload};
use installer_core::manifest::ReleaseManifest;
use installer_core::state::InstallScope;
use installer_core::switch::perform_fresh_install;
use installer_core::ui_contract::{InstallDefaults, UiHost};
use installer_core::win_shell::{
    default_install_dir, is_directory_writable, launcher_exe_path, relaunch_elevated,
};
use installer_ui::{NshUiHost, run_with_progress_window};

#[derive(Parser)]
#[command(
    name = "cherry-setup",
    about = "Cherry Studio Windows Installer (offline embedded or thin online)"
)]
struct Cli {
    /// Custom installation directory (overrides default `%LOCALAPPDATA%\Programs\Cherry Studio`).
    #[arg(long)]
    install_dir: Option<PathBuf>,

    /// Install for all users (Program Files + HKLM; requests UAC elevation when needed).
    #[arg(long)]
    per_machine: bool,

    /// Run non-interactively without displaying the `nsh` install wizard.
    #[arg(long)]
    silent: bool,

    /// Skip creating a Desktop shortcut.
    #[arg(long)]
    no_desktop_shortcut: bool,

    /// Skip launching Cherry Studio after installation completes.
    #[arg(long)]
    no_launch: bool,

    /// Manifest URL for thin online installer mode (ignored when offline payload is embedded).
    #[arg(long)]
    manifest_url: Option<String>,

    /// Bundle URL for thin online installer mode (ignored when offline payload is embedded).
    #[arg(long)]
    bundle_url: Option<String>,

    /// Ed25519 public key (base64) used to verify the release manifest.
    #[arg(long)]
    public_key_b64: String,
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let ui = NshUiHost::new(cli.silent);

    let default_scope = if cli.per_machine {
        InstallScope::PerMachine
    } else {
        InstallScope::PerUser
    };
    let defaults = InstallDefaults {
        install_dir: cli
            .install_dir
            .clone()
            .unwrap_or_else(|| default_install_dir(default_scope)),
        scope: default_scope,
        create_desktop_shortcut: !cli.no_desktop_shortcut,
        create_start_menu_shortcut: true,
        launch_after_install: !cli.no_launch,
    };

    let choice = match ui.prompt_install_options(&defaults) {
        Ok(c) => c,
        Err(err) => {
            ui.show_error("Installation Cancelled", &err.to_string());
            return ExitCode::FAILURE;
        }
    };

    // Request UAC elevation only when the chosen target directory is not writable by current user.
    if !is_directory_writable(&choice.install_dir) {
        let mut args = vec![
            "--install-dir".to_string(),
            choice.install_dir.to_string_lossy().into_owned(),
            "--public-key-b64".to_string(),
            cli.public_key_b64.clone(),
            "--silent".to_string(),
        ];
        if choice.scope == InstallScope::PerMachine {
            args.push("--per-machine".to_string());
        }
        if !choice.create_desktop_shortcut {
            args.push("--no-desktop-shortcut".to_string());
        }
        if !choice.launch_after_install {
            args.push("--no-launch".to_string());
        }
        if let Some(ref u) = cli.manifest_url {
            args.push("--manifest-url".to_string());
            args.push(u.clone());
        }
        if let Some(ref u) = cli.bundle_url {
            args.push("--bundle-url".to_string());
            args.push(u.clone());
        }
        return if relaunch_elevated(&args).is_ok() {
            ExitCode::SUCCESS
        } else {
            ui.show_error(
                "Permission Required",
                "Administrator permission is required to install into the chosen directory.",
            );
            ExitCode::FAILURE
        };
    }

    let install_dir = choice.install_dir.clone();
    let launch_after = choice.launch_after_install;
    let manifest_url = cli.manifest_url.clone();
    let bundle_url = cli.bundle_url.clone();
    let public_key_b64 = cli.public_key_b64.clone();

    let result = run_with_progress_window("Installing Cherry Studio", cli.silent, move |progress_ui| {
        let exe = std::env::current_exe()?;
        let (manifest, source): (ReleaseManifest, Box<dyn BundleSource>) =
            if let Some(embedded) = open_embedded_payload(&exe)? {
                (embedded.manifest, Box::new(embedded.bundle))
            } else {
                let m_url = manifest_url.as_deref().ok_or_else(|| {
                    installer_core::error::InstallerError::InvalidManifest(
                        "online setup requires --manifest-url".into(),
                    )
                })?;
                let b_url = bundle_url.as_deref().ok_or_else(|| {
                    installer_core::error::InstallerError::InvalidBundle(
                        "online setup requires --bundle-url".into(),
                    )
                })?;
                let body = ureq::get(m_url)
                    .set("User-Agent", "CherryStudio-Setup/0.1")
                    .call()
                    .map_err(|e| installer_core::error::InstallerError::Http {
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

        perform_fresh_install(
            &choice.install_dir,
            choice.scope,
            choice.create_desktop_shortcut,
            choice.create_start_menu_shortcut,
            &manifest,
            &public_key_b64,
            source.as_ref(),
            progress_ui,
        )?;
        Ok(())
    });

    match result {
        Ok(()) => {
            if launch_after {
                let _ = Command::new(launcher_exe_path(&install_dir)).spawn();
            }
            ExitCode::SUCCESS
        }
        Err(_) => ExitCode::FAILURE,
    }
}
