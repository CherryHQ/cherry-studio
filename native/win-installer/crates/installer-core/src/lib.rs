pub mod bundle;
pub mod error;
pub mod manifest;
pub mod portable;
pub mod pubkey_slot;
pub mod staging;
pub mod state;
pub mod switch;
pub mod ui_contract;
pub mod win_shell;

use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

use sha2::{Digest, Sha256};

/// Shared Windows AppUserModelID — matches `electron-builder.yml` `appId` and `main.ts`.
pub const APP_ID: &str = "com.kangfenmao.CherryStudio";
pub const APP_NAME: &str = "Cherry Studio";
pub const APP_DESCRIPTION: &str = "Cherry Studio";
pub const LAUNCHER_EXE_NAME: &str = "Cherry Studio.exe";
pub const UPDATER_EXE_NAME: &str = "updater.exe";
pub const PROTOCOL_SCHEME: &str = "cherrystudio";
/// Preserves the existing NSIS Uninstall registry key for seamless in-place migration.
pub const UNINSTALL_REG_GUID: &str = "41a4ccd8-bcc0-5710-9eee-0e164da68057";

/// Environment variables passed from `cherry-launcher` to the versioned Electron process.
pub const ENV_LAUNCHER_EXE: &str = "CHERRY_LAUNCHER_EXE";
pub const ENV_INSTALL_DIR: &str = "CHERRY_INSTALL_DIR";
pub const ENV_UPDATER_PUBLIC_KEY: &str = "CHERRY_WIN_UPDATER_PUBLIC_KEY";
pub const ENV_STATE_FILE: &str = "CHERRY_WIN_STATE_FILE";

/// Standard Electron Portable environment variables injected when `cherry-launcher` runs
/// as a self-extracting Rust Portable executable.
pub const ENV_PORTABLE_DIR: &str = "PORTABLE_EXECUTABLE_DIR";
pub const ENV_PORTABLE_FILE: &str = "PORTABLE_EXECUTABLE_FILE";
pub const ENV_PORTABLE_APP_FILENAME: &str = "PORTABLE_EXECUTABLE_APP_FILENAME";

pub const STATE_FILE_NAME: &str = "state.json";
pub const VERSIONS_DIR_NAME: &str = "versions";
pub const STAGING_DIR_NAME: &str = "staging";
pub const READY_MARKER_NAME: &str = ".ready";
pub const MANIFEST_COPY_NAME: &str = ".manifest.json";

/// Compute lowercase hex SHA-256 digest of a byte slice.
pub fn sha256_bytes(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

/// Compute lowercase hex SHA-256 digest of a file on disk using streaming reads.
pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}
