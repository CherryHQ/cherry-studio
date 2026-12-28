use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::STATE_FILE_NAME;
use crate::error::{InstallerError, Result};

pub const STATE_SCHEMA_VERSION: u32 = 1;
/// Number of consecutive early crashes (< 10s before `WhenReady`) that triggers automatic rollback.
pub const MAX_PENDING_BOOT_FAILURES: u32 = 2;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum InstallScope {
    #[default]
    PerUser,
    PerMachine,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallState {
    pub schema_version: u32,
    pub active_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_version: Option<String>,
    pub pending_verification: bool,
    pub boot_failures: u32,
    pub channel: String,
    pub arch: String,
    pub install_scope: InstallScope,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CrashDecision {
    KeepCurrent { boot_failures: u32 },
    RolledBack { from: String, to: String },
}

impl InstallState {
    pub fn new_initial(
        version: impl Into<String>,
        channel: impl Into<String>,
        arch: impl Into<String>,
        install_scope: InstallScope,
    ) -> Self {
        Self {
            schema_version: STATE_SCHEMA_VERSION,
            active_version: version.into(),
            previous_version: None,
            pending_verification: false,
            boot_failures: 0,
            channel: channel.into(),
            arch: arch.into(),
            install_scope,
        }
    }

    pub fn file_path(install_root: &Path) -> PathBuf {
        install_root.join(STATE_FILE_NAME)
    }

    pub fn load(install_root: &Path) -> Result<Self> {
        let path = Self::file_path(install_root);
        let raw = fs::read_to_string(&path).map_err(|e| InstallerError::io(&path, e))?;
        let state: Self = serde_json::from_str(&raw)?;
        if state.schema_version != STATE_SCHEMA_VERSION {
            return Err(InstallerError::StateCorrupt(format!(
                "unsupported state schemaVersion {}",
                state.schema_version
            )));
        }
        if state.active_version.trim().is_empty() {
            return Err(InstallerError::StateCorrupt(
                "activeVersion is empty".into(),
            ));
        }
        Ok(state)
    }

    /// Atomically persist `state.json` (write sibling temp file -> sync_all -> atomic replace).
    pub fn save_atomic(&self, install_root: &Path) -> Result<()> {
        fs::create_dir_all(install_root).map_err(|e| InstallerError::io(install_root, e))?;
        let final_path = Self::file_path(install_root);
        let tmp_path = install_root.join(format!("{STATE_FILE_NAME}.tmp.{}", std::process::id()));
        let bytes = serde_json::to_vec_pretty(self)?;
        {
            let mut file = File::create(&tmp_path).map_err(|e| InstallerError::io(&tmp_path, e))?;
            file.write_all(&bytes)
                .map_err(|e| InstallerError::io(&tmp_path, e))?;
            file.sync_all()
                .map_err(|e| InstallerError::io(&tmp_path, e))?;
        }
        atomic_replace(&tmp_path, &final_path)?;
        Ok(())
    }

    /// Transition to a newly staged version with `pending_verification = true` so `cherry-launcher`
    /// can automatically roll back if the new build fails to start.
    pub fn activate_version(&mut self, next_version: impl Into<String>) {
        let next = next_version.into();
        if self.active_version != next {
            self.previous_version = Some(self.active_version.clone());
            self.active_version = next;
        }
        self.pending_verification = true;
        self.boot_failures = 0;
    }

    /// Called by Electron once `WhenReady` succeeds.
    pub fn confirm_boot(&mut self) {
        self.pending_verification = false;
        self.boot_failures = 0;
    }

    /// Record an early non-zero exit during a pending activation and roll back if threshold reached.
    pub fn record_early_crash(&mut self) -> CrashDecision {
        if !self.pending_verification {
            return CrashDecision::KeepCurrent {
                boot_failures: self.boot_failures,
            };
        }
        self.boot_failures += 1;
        if self.boot_failures >= MAX_PENDING_BOOT_FAILURES
            && let Some(prev) = self.previous_version.clone()
        {
            let failed = std::mem::replace(&mut self.active_version, prev.clone());
            self.previous_version = None;
            self.pending_verification = false;
            self.boot_failures = 0;
            return CrashDecision::RolledBack {
                from: failed,
                to: prev,
            };
        }
        CrashDecision::KeepCurrent {
            boot_failures: self.boot_failures,
        }
    }
}

/// Replace `dst` with `src` atomically on both Windows (`MoveFileExW`) and POSIX (`rename`).
pub(crate) fn atomic_replace(src: &Path, dst: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::Storage::FileSystem::{
            MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
        };
        use windows::core::PCWSTR;

        let src_w: Vec<u16> = src.as_os_str().encode_wide().chain(Some(0)).collect();
        let dst_w: Vec<u16> = dst.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe {
            MoveFileExW(
                PCWSTR(src_w.as_ptr()),
                PCWSTR(dst_w.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
            .map_err(|e| InstallerError::io(dst, std::io::Error::other(e.to_string())))?;
        }
        Ok(())
    }

    #[cfg(not(windows))]
    {
        fs::rename(src, dst).map_err(|e| InstallerError::io(dst, e))
    }
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;

    #[test]
    fn persists_atomically_and_rolls_back_after_two_early_crashes() {
        let dir = tempdir().unwrap();
        let state = InstallState::new_initial("2.3.0", "latest", "x64", InstallScope::PerUser);
        state.save_atomic(dir.path()).unwrap();

        let mut loaded = InstallState::load(dir.path()).unwrap();
        loaded.activate_version("2.3.1");
        loaded.save_atomic(dir.path()).unwrap();
        assert!(loaded.pending_verification);
        assert_eq!(loaded.previous_version.as_deref(), Some("2.3.0"));

        assert_eq!(
            loaded.record_early_crash(),
            CrashDecision::KeepCurrent { boot_failures: 1 }
        );
        assert_eq!(
            loaded.record_early_crash(),
            CrashDecision::RolledBack {
                from: "2.3.1".to_string(),
                to: "2.3.0".to_string(),
            }
        );
        assert_eq!(loaded.active_version, "2.3.0");
        assert!(!loaded.pending_verification);
    }
}
