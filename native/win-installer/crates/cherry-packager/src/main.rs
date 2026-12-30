use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use installer_core::bundle::{assemble_offline_setup, pack_directory};
use installer_core::manifest::{ReleaseManifest, generate_signing_keypair, sign_manifest};
use installer_core::pubkey_slot::stamp_public_key_file;
use serde_json::json;

#[derive(Parser)]
#[command(
    name = "cherry-packager",
    about = "Build Cherry Studio Windows .csbundle, signed manifest.json, and offline setup.exe"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Generate a new Ed25519 keypair (base64 private/public) for signing manifests.
    Keygen {
        /// Output machine-readable JSON (`{"privateKeyB64":...,"publicKeyB64":...}`).
        #[arg(long)]
        json: bool,
    },

    /// Pack an unpacked app directory into `.csbundle`, signed `manifest.json`, and optional offline `setup.exe`.
    Pack {
        #[arg(long, alias = "input-dir")]
        source_dir: PathBuf,
        #[arg(long)]
        out_dir: Option<PathBuf>,
        #[arg(long)]
        output_bundle: Option<PathBuf>,
        #[arg(long)]
        output_manifest: Option<PathBuf>,
        #[arg(long)]
        output_setup: Option<PathBuf>,
        #[arg(long)]
        version: String,
        #[arg(long, default_value = "x64")]
        arch: String,
        #[arg(long, default_value = "latest")]
        channel: String,
        #[arg(long, alias = "launcher-bin")]
        launcher: Option<PathBuf>,
        #[arg(long, alias = "updater-bin")]
        updater: Option<PathBuf>,
        #[arg(long)]
        setup_stub: Option<PathBuf>,
        #[arg(long)]
        private_key_b64: String,
        #[arg(long, default_value = "release-2026-01")]
        key_id: String,
        #[arg(long, default_value_t = 6)]
        zstd_level: i32,
    },

    /// Assemble an offline self-contained `setup.exe` from an existing stub, bundle, and signed manifest.
    BuildSetup {
        #[arg(long)]
        setup_stub: PathBuf,
        #[arg(long)]
        bundle: PathBuf,
        #[arg(long)]
        manifest: PathBuf,
        #[arg(long)]
        output: PathBuf,
    },

    /// Stamp a trusted Ed25519 public key into a precompiled `cherry-launcher` or `cherry-updater` binary
    /// before Authenticode signing, keeping cached/prebuilt binaries 100% key-independent.
    StampKey {
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        output: PathBuf,
        #[arg(long)]
        public_key_b64: String,
    },
}

fn ensure_parent_dir(path: &std::path::Path) -> std::io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }
    Ok(())
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Commands::Keygen { json: as_json } => {
            let (priv_b64, pub_b64) = generate_signing_keypair();
            if as_json {
                println!(
                    "{}",
                    json!({
                        "privateKeyB64": priv_b64,
                        "publicKeyB64": pub_b64,
                    })
                );
            } else {
                println!("PRIVATE_KEY_B64={priv_b64}");
                println!("PUBLIC_KEY_B64={pub_b64}");
            }
            ExitCode::SUCCESS
        }
        Commands::Pack {
            source_dir,
            out_dir,
            output_bundle,
            output_manifest,
            output_setup,
            version,
            arch,
            channel,
            launcher,
            updater,
            setup_stub,
            private_key_b64,
            key_id,
            zstd_level,
        } => {
            let base_out = out_dir.unwrap_or_else(|| PathBuf::from("."));
            let bundle_path = output_bundle.unwrap_or_else(|| {
                base_out.join(format!("Cherry-Studio-{version}-win-{arch}-update.csbundle"))
            });
            let manifest_path = output_manifest.unwrap_or_else(|| {
                base_out.join(format!("{channel}-win-{arch}-manifest.json"))
            });

            if let Err(err) = ensure_parent_dir(&bundle_path)
                .and_then(|()| ensure_parent_dir(&manifest_path))
            {
                eprintln!("Failed to create output directory: {err}");
                return ExitCode::FAILURE;
            }

            let mut manifest = match pack_directory(
                &source_dir,
                &bundle_path,
                &version,
                &arch,
                &channel,
                launcher.as_deref(),
                updater.as_deref(),
                zstd_level,
            ) {
                Ok(m) => m,
                Err(err) => {
                    eprintln!("Pack failed: {err}");
                    return ExitCode::FAILURE;
                }
            };

            if let Err(err) = sign_manifest(&mut manifest, &private_key_b64, key_id) {
                eprintln!("Signing manifest failed: {err}");
                return ExitCode::FAILURE;
            }

            let manifest_json = match serde_json::to_vec_pretty(&manifest) {
                Ok(b) => b,
                Err(err) => {
                    eprintln!("Serialize manifest failed: {err}");
                    return ExitCode::FAILURE;
                }
            };
            if let Err(err) = fs::write(&manifest_path, manifest_json) {
                eprintln!("Write manifest failed: {err}");
                return ExitCode::FAILURE;
            }
            println!("Wrote {}", bundle_path.display());
            println!("Wrote {}", manifest_path.display());

            if let Some(stub) = setup_stub {
                let offline_setup = output_setup.unwrap_or_else(|| {
                    base_out.join(format!("Cherry-Studio-{version}-win-{arch}-setup.exe"))
                });
                if let Err(err) = ensure_parent_dir(&offline_setup) {
                    eprintln!("Failed to create setup output directory: {err}");
                    return ExitCode::FAILURE;
                }
                if let Err(err) =
                    assemble_offline_setup(&stub, &bundle_path, &manifest, &offline_setup)
                {
                    eprintln!("Assemble offline setup failed: {err}");
                    return ExitCode::FAILURE;
                }
                println!("Wrote {}", offline_setup.display());
            }

            ExitCode::SUCCESS
        }
        Commands::BuildSetup {
            setup_stub,
            bundle,
            manifest: manifest_path,
            output,
        } => {
            let raw = match fs::read_to_string(&manifest_path) {
                Ok(s) => s,
                Err(err) => {
                    eprintln!("Read manifest failed: {err}");
                    return ExitCode::FAILURE;
                }
            };
            let manifest: ReleaseManifest = match serde_json::from_str(&raw) {
                Ok(m) => m,
                Err(err) => {
                    eprintln!("Parse manifest failed: {err}");
                    return ExitCode::FAILURE;
                }
            };
            if let Err(err) = ensure_parent_dir(&output) {
                eprintln!("Failed to create setup output directory: {err}");
                return ExitCode::FAILURE;
            }
            if let Err(err) = assemble_offline_setup(&setup_stub, &bundle, &manifest, &output) {
                eprintln!("Assemble offline setup failed: {err}");
                return ExitCode::FAILURE;
            }
            println!("Wrote {}", output.display());
            ExitCode::SUCCESS
        }
        Commands::StampKey {
            input,
            output,
            public_key_b64,
        } => {
            if let Err(err) = stamp_public_key_file(&input, &output, &public_key_b64) {
                eprintln!("Stamp public key failed: {err}");
                return ExitCode::FAILURE;
            }
            println!("Stamped {}", output.display());
            ExitCode::SUCCESS
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_both_explicit_output_pack_and_build_setup_commands() {
        let keygen = Cli::try_parse_from(["cherry-packager", "keygen", "--json"]).unwrap();
        assert!(matches!(keygen.command, Commands::Keygen { json: true }));

        let pack = Cli::try_parse_from([
            "cherry-packager",
            "pack",
            "--input-dir",
            "/tmp/win-unpacked",
            "--output-bundle",
            "/tmp/out/Cherry-Studio-2.3.0-win-x64-update.csbundle",
            "--output-manifest",
            "/tmp/out/latest-win-x64-manifest.json",
            "--version",
            "2.3.0",
            "--arch",
            "x64",
            "--channel",
            "latest",
            "--launcher-bin",
            "/tmp/launcher.exe",
            "--updater-bin",
            "/tmp/updater.exe",
            "--private-key-b64",
            "dummy",
        ])
        .unwrap();
        assert!(matches!(pack.command, Commands::Pack { .. }));

        let build_setup = Cli::try_parse_from([
            "cherry-packager",
            "build-setup",
            "--setup-stub",
            "/tmp/setup.exe",
            "--bundle",
            "/tmp/out/app.csbundle",
            "--manifest",
            "/tmp/out/manifest.json",
            "--output",
            "/tmp/out/Cherry-Studio-2.3.0-win-x64-setup.exe",
        ])
        .unwrap();
        assert!(matches!(build_setup.command, Commands::BuildSetup { .. }));

        let stamp_key = Cli::try_parse_from([
            "cherry-packager",
            "stamp-key",
            "--input",
            "/tmp/prebuilt/cherry-launcher.exe",
            "--output",
            "/tmp/staged/cherry-launcher.exe",
            "--public-key-b64",
            "dummy",
        ])
        .unwrap();
        assert!(matches!(stamp_key.command, Commands::StampKey { .. }));
    }
}
