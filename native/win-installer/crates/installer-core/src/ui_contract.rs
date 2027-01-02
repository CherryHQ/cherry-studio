use std::io::{self, Write};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::state::InstallScope;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProgressPhase {
    Preparing,
    Downloading,
    Verifying,
    Staging,
    WaitingForExit,
    Activating,
    RegisteringShell,
    Completed,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEvent {
    pub phase: ProgressPhase,
    /// `0.0..=1.0` when determinate, `None` for indeterminate pulse.
    pub fraction: Option<f32>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transferred_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct InstallDefaults {
    pub install_dir: PathBuf,
    pub scope: InstallScope,
    pub create_desktop_shortcut: bool,
    pub create_start_menu_shortcut: bool,
    pub launch_after_install: bool,
}

#[derive(Debug, Clone)]
pub struct InstallChoice {
    pub install_dir: PathBuf,
    pub scope: InstallScope,
    pub create_desktop_shortcut: bool,
    pub create_start_menu_shortcut: bool,
    pub launch_after_install: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockingProcess {
    pub pid: u32,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockAction {
    Retry,
    ForceClose,
    Cancel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UninstallChoice {
    pub confirmed: bool,
    pub remove_user_data: bool,
}

/// Decoupled UI boundary between `installer-core` and `installer-ui` (`longbridge/nsh`).
/// Any UI implementation (NSH native Win32/Direct2D or headless CLI/CI) implements this trait.
pub trait UiHost: Send + Sync {
    fn on_progress(&self, event: ProgressEvent);

    fn prompt_install_options(&self, defaults: &InstallDefaults) -> Result<InstallChoice>;

    fn prompt_blocking_processes(&self, processes: &[BlockingProcess]) -> Result<LockAction>;

    fn prompt_uninstall(&self, install_dir: &PathBuf) -> Result<UninstallChoice>;

    fn show_error(&self, title: &str, message: &str);
}

/// Non-interactive UI host used for background staging (`--stage`), silent installs, and tests.
#[derive(Debug, Default)]
pub struct HeadlessUiHost {
    pub quiet: bool,
    pub force_close_on_lock: bool,
    pub remove_user_data_on_uninstall: bool,
}

impl UiHost for HeadlessUiHost {
    fn on_progress(&self, event: ProgressEvent) {
        if !self.quiet {
            let pct = event
                .fraction
                .map(|f| format!("{:3.0}%", (f.clamp(0.0, 1.0)) * 100.0))
                .unwrap_or_else(|| " -- ".to_string());
            eprintln!("[{:?}] {} {}", event.phase, pct, event.message);
        }
    }

    fn prompt_install_options(&self, defaults: &InstallDefaults) -> Result<InstallChoice> {
        Ok(InstallChoice {
            install_dir: defaults.install_dir.clone(),
            scope: defaults.scope,
            create_desktop_shortcut: defaults.create_desktop_shortcut,
            create_start_menu_shortcut: defaults.create_start_menu_shortcut,
            launch_after_install: defaults.launch_after_install,
        })
    }

    fn prompt_blocking_processes(&self, _processes: &[BlockingProcess]) -> Result<LockAction> {
        Ok(if self.force_close_on_lock {
            LockAction::ForceClose
        } else {
            LockAction::Retry
        })
    }

    fn prompt_uninstall(&self, _install_dir: &PathBuf) -> Result<UninstallChoice> {
        Ok(UninstallChoice {
            confirmed: true,
            remove_user_data: self.remove_user_data_on_uninstall,
        })
    }

    fn show_error(&self, title: &str, message: &str) {
        eprintln!("ERROR [{title}]: {message}");
    }
}

/// Machine-readable NDJSON progress reporter for `updater.exe stage --json-progress`.
/// Electron's `AppUpdaterService` parses each stdout line to drive in-app progress bars.
#[derive(Debug, Default)]
pub struct JsonProgressUiHost;

impl UiHost for JsonProgressUiHost {
    fn on_progress(&self, event: ProgressEvent) {
        if let Ok(line) = serde_json::to_string(&event) {
            let mut out = io::stdout().lock();
            let _ = writeln!(out, "{line}");
            let _ = out.flush();
        }
    }

    fn prompt_install_options(&self, defaults: &InstallDefaults) -> Result<InstallChoice> {
        HeadlessUiHost::default().prompt_install_options(defaults)
    }

    fn prompt_blocking_processes(&self, processes: &[BlockingProcess]) -> Result<LockAction> {
        HeadlessUiHost::default().prompt_blocking_processes(processes)
    }

    fn prompt_uninstall(&self, install_dir: &PathBuf) -> Result<UninstallChoice> {
        HeadlessUiHost::default().prompt_uninstall(install_dir)
    }

    fn show_error(&self, title: &str, message: &str) {
        let payload = serde_json::json!({
            "phase": ProgressPhase::Failed,
            "fraction": null,
            "message": title,
            "detail": message
        });
        let mut out = io::stdout().lock();
        let _ = writeln!(out, "{payload}");
        let _ = out.flush();
        eprintln!("ERROR [{title}]: {message}");
    }
}
