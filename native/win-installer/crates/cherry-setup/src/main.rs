#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

use std::path::PathBuf;
use std::process::{Command, ExitCode};

use clap::Parser;
use installer_core::bundle::{BundleSource, HttpBundleSource, open_embedded_payload};
use installer_core::error::InstallerError;
use installer_core::manifest::ReleaseManifest;
use installer_core::state::InstallScope;
use installer_core::switch::perform_fresh_install;
use installer_core::ui_contract::{InstallChoice, InstallDefaults, UiHost};
use installer_core::win_shell::{
    default_install_dir, is_directory_writable, launcher_exe_path, relaunch_elevated,
};
use installer_ui::{NshUiHost, run_setup_wizard_with_version};

/// Trusted release verification public key injected at CI release build time.
/// Double-clicking an offline setup executable uses this key without CLI arguments.
const BUILTIN_PUBLIC_KEY_B64: Option<&str> = option_env!("CHERRY_INSTALLER_PUBLIC_KEY_B64");

#[derive(Parser, Debug)]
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

    /// Skip creating a Start Menu shortcut.
    #[arg(long)]
    no_start_menu_shortcut: bool,

    /// Skip launching Cherry Studio after installation completes.
    #[arg(long)]
    no_launch: bool,

    /// Manifest URL for thin online installer mode (ignored when offline payload is embedded).
    #[arg(long)]
    manifest_url: Option<String>,

    /// Bundle URL for thin online installer mode (ignored when offline payload is embedded).
    #[arg(long)]
    bundle_url: Option<String>,

    /// Override Ed25519 public key (base64) for development/testing (defaults to build-time key).
    #[arg(long)]
    public_key_b64: Option<String>,
}

/// Translate legacy NSIS flags (`/S`, `/D=<path>`, `/allusers`, `/currentuser`) into clap flags
/// so automated scripts and E2E regression tests using NSIS conventions work seamlessly.
fn preprocess_nsis_args<I, S>(raw: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let items: Vec<String> = raw.into_iter().map(Into::into).collect();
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
    if let Some(key) = BUILTIN_PUBLIC_KEY_B64.map(str::trim).filter(|k| !k.is_empty()) {
        return Ok(key.to_string());
    }
    Err(InstallerError::SignatureInvalid(
        "no Ed25519 manifest public key configured (pass --public-key-b64 or build with CHERRY_INSTALLER_PUBLIC_KEY_B64)".into(),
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

    if choice.launch_after_install {
        let _ = Command::new(launcher_exe_path(&choice.install_dir)).spawn();
    }
    Ok(())
}

fn main() -> ExitCode {
    let normalized = preprocess_nsis_args(std::env::args());
    let cli = Cli::parse_from(normalized);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_double_click_launch_with_zero_cli_arguments() {
        let parsed = Cli::try_parse_from(["Cherry-Studio-setup.exe"])
            .expect("setup executable must parse cleanly when launched from Explorer with no args");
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
        assert!(parsed.silent);
        assert_eq!(
            parsed.install_dir,
            Some(PathBuf::from(r"C:\Program Files\Cherry Studio"))
        );
    }
}
