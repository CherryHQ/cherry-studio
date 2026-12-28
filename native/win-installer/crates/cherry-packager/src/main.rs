use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use installer_core::bundle::{assemble_offline_setup, pack_directory};
use installer_core::manifest::{generate_signing_keypair, sign_manifest};

#[derive(Parser)]
#[command(name = "cherry-packager", about = "Build Cherry Studio Windows .csbundle, signed manifest.json, and offline setup.exe")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Generate a new Ed25519 keypair (base64 private/public) for signing manifests.
    Keygen,

    /// Pack an unpacked app directory into `.csbundle`, signed `manifest.json`, and optional offline `setup.exe`.
    Pack {
        #[arg(long)]
        source_dir: PathBuf,
        #[arg(long)]
        out_dir: PathBuf,
        #[arg(long)]
        version: String,
        #[arg(long, default_value = "x64")]
        arch: String,
        #[arg(long, default_value = "latest")]
        channel: String,
        #[arg(long)]
        launcher: Option<PathBuf>,
        #[arg(long)]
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
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Commands::Keygen => {
            let (priv_b64, pub_b64) = generate_signing_keypair();
            println!("PRIVATE_KEY_B64={priv_b64}");
            println!("PUBLIC_KEY_B64={pub_b64}");
            ExitCode::SUCCESS
        }
        Commands::Pack {
            source_dir,
            out_dir,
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
            if let Err(err) = fs::create_dir_all(&out_dir) {
                eprintln!("Failed to create output directory: {err}");
                return ExitCode::FAILURE;
            }
            let bundle_name = format!("Cherry-Studio-{version}-{arch}-update.csbundle");
            let manifest_name = format!("Cherry-Studio-{version}-{arch}-manifest.json");
            let bundle_path = out_dir.join(&bundle_name);
            let manifest_path = out_dir.join(&manifest_name);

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
                let offline_setup = out_dir.join(format!("Cherry-Studio-{version}-{arch}-setup.exe"));
                if let Err(err) = assemble_offline_setup(&stub, &bundle_path, &manifest, &offline_setup) {
                    eprintln!("Assemble offline setup failed: {err}");
                    return ExitCode::FAILURE;
                }
                println!("Wrote {}", offline_setup.display());
            }

            ExitCode::SUCCESS
        }
    }
}
