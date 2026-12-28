//! Native pure-Rust UI built on stable `longbridge/nsh` (`0.11.1`, Win32 + Direct2D on Windows).
//!
//! All `nsh` imports are strictly isolated inside this crate behind the `installer_core::ui_contract::UiHost`
//! boundary so `installer-core` and `cherry-launcher` stay completely UI-agnostic.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

#[cfg(any(target_os = "linux", target_os = "windows"))]
use installer_core::APP_ID;
use installer_core::error::{InstallerError, Result};
use installer_core::state::InstallScope;
use installer_core::ui_contract::{
    BlockingProcess, HeadlessUiHost, InstallChoice, InstallDefaults, LockAction, ProgressEvent,
    ProgressPhase, UiHost, UninstallChoice,
};
use nsh_base::{button, input, theme};
use nsh_core::{element::desktop::window as app_window, prelude::*};

#[cfg(target_os = "linux")]
use nsh_platform_linux as platform;
#[cfg(target_os = "macos")]
use nsh_platform_macos as platform;
#[cfg(target_os = "windows")]
use nsh_platform_windows as platform;

#[derive(Debug, Clone)]
pub struct UiSnapshot {
    pub title: String,
    pub subtitle: String,
    pub progress_fraction: f32,
    pub detail: String,
    pub is_error: bool,
    pub is_done: bool,
    pub install_dir: String,
    pub create_desktop_shortcut: bool,
    pub create_start_menu_shortcut: bool,
    pub remove_user_data: bool,
    pub blocking_processes: Vec<BlockingProcess>,
}

impl Default for UiSnapshot {
    fn default() -> Self {
        Self {
            title: "Cherry Studio".to_string(),
            subtitle: "Preparing...".to_string(),
            progress_fraction: 0.0,
            detail: String::new(),
            is_error: false,
            is_done: false,
            install_dir: String::new(),
            create_desktop_shortcut: true,
            create_start_menu_shortcut: true,
            remove_user_data: false,
            blocking_processes: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowMode {
    SetupWizard,
    UpdateProgress,
    UninstallConfirm,
}

struct SharedUiState {
    mode: WindowMode,
    snapshot: UiSnapshot,
    install_choice: Option<InstallChoice>,
    uninstall_choice: Option<UninstallChoice>,
    cancelled: bool,
}

static SHARED_STATE: OnceLock<Arc<Mutex<SharedUiState>>> = OnceLock::new();

fn state_handle() -> &'static Arc<Mutex<SharedUiState>> {
    SHARED_STATE.get_or_init(|| {
        Arc::new(Mutex::new(SharedUiState {
            mode: WindowMode::UpdateProgress,
            snapshot: UiSnapshot::default(),
            install_choice: None,
            uninstall_choice: None,
            cancelled: false,
        }))
    })
}

/// Update the live snapshot rendered by the `nsh` progress window.
pub fn publish_progress(event: &ProgressEvent) {
    if let Ok(mut guard) = state_handle().lock() {
        guard.snapshot.subtitle = event.message.clone();
        guard.snapshot.detail = event.detail.clone().unwrap_or_default();
        if let Some(f) = event.fraction {
            guard.snapshot.progress_fraction = f.clamp(0.0, 1.0);
        }
        guard.snapshot.is_error = event.phase == ProgressPhase::Failed;
        guard.snapshot.is_done = event.phase == ProgressPhase::Completed;
    }
}

/// Root `nsh` component rendering the active Cherry Studio installer / updater / uninstaller screen.
#[component]
pub fn InstallerApp() -> impl IntoElement {
    let initial = state_handle()
        .lock()
        .map(|s| (s.mode, s.snapshot.clone()))
        .unwrap_or((WindowMode::UpdateProgress, UiSnapshot::default()));

    let mode = initial.0;
    let initial_snap = initial.1;

    let dir_sig = signal(initial_snap.install_dir.clone());
    let desktop_sig = signal(initial_snap.create_desktop_shortcut);
    let start_menu_sig = signal(initial_snap.create_start_menu_shortcut);
    let remove_data_sig = signal(initial_snap.remove_user_data);
    let status_sig = signal(initial_snap.subtitle.clone());
    let detail_sig = signal(initial_snap.detail.clone());
    let pct_sig = signal((initial_snap.progress_fraction * 100.0).round() as u32);

    let body = move || match mode {
        WindowMode::SetupWizard => view()
            .flex_1()
            .p_6()
            .gap_4()
            .bg(move || theme().background)
            .child(
                text("Install Cherry Studio")
                    .text_color(move || theme().foreground),
            )
            .child(
                text("Choose an installation directory. Updates reuse unchanged files automatically.")
                    .text_color(move || theme().muted_foreground),
            )
            .child(
                view()
                    .gap_2()
                    .child(text("Install Location").text_color(move || theme().foreground))
                    .child(
                        input()
                            .value(move || dir_sig.get())
                            .on_change(move |v: &str| dir_sig.set(v.to_owned()))
                            .placeholder("C:\\Users\\...\\Cherry Studio")
                            .px_3()
                            .py_2()
                            .border_1()
                            .border_color(move || theme().input)
                            .rounded(move || theme().radius)
                            .text_color(move || theme().foreground),
                    ),
            )
            .child(
                view()
                    .flex_row()
                    .gap_3()
                    .child(
                        button()
                            .on_press(move || desktop_sig.set(!desktop_sig.get_untracked()))
                            .px_3()
                            .py_2()
                            .border_1()
                            .border_color(move || theme().border)
                            .rounded(move || theme().radius)
                            .child(
                                text(move || {
                                    if desktop_sig.get() {
                                        "[x] Desktop shortcut"
                                    } else {
                                        "[ ] Desktop shortcut"
                                    }
                                })
                                .text_color(move || theme().foreground),
                            ),
                    )
                    .child(
                        button()
                            .on_press(move || start_menu_sig.set(!start_menu_sig.get_untracked()))
                            .px_3()
                            .py_2()
                            .border_1()
                            .border_color(move || theme().border)
                            .rounded(move || theme().radius)
                            .child(
                                text(move || {
                                    if start_menu_sig.get() {
                                        "[x] Start Menu shortcut"
                                    } else {
                                        "[ ] Start Menu shortcut"
                                    }
                                })
                                .text_color(move || theme().foreground),
                            ),
                    ),
            )
            .child(
                view()
                    .flex_row()
                    .justify_end()
                    .gap_2()
                    .child(
                        button()
                            .on_press(move || {
                                if let Ok(mut guard) = state_handle().lock() {
                                    guard.cancelled = true;
                                }
                                std::process::exit(0);
                            })
                            .px_4()
                            .py_2()
                            .border_1()
                            .border_color(move || theme().border)
                            .rounded(move || theme().radius)
                            .child(text("Cancel").text_color(move || theme().foreground)),
                    )
                    .child(
                        button()
                            .on_press(move || {
                                let chosen = PathBuf::from(dir_sig.get_untracked());
                                if let Ok(mut guard) = state_handle().lock() {
                                    guard.install_choice = Some(InstallChoice {
                                        install_dir: chosen,
                                        scope: InstallScope::PerUser,
                                        create_desktop_shortcut: desktop_sig.get_untracked(),
                                        create_start_menu_shortcut: start_menu_sig.get_untracked(),
                                        launch_after_install: true,
                                    });
                                }
                                std::process::exit(0);
                            })
                            .px_4()
                            .py_2()
                            .rounded(move || theme().radius)
                            .bg(move || theme().primary)
                            .child(text("Install").text_color(move || theme().primary_foreground)),
                    ),
            ),

        WindowMode::UpdateProgress => view()
            .flex_1()
            .p_6()
            .gap_4()
            .justify_center()
            .bg(move || theme().background)
            .child(
                text("Updating Cherry Studio")
                    .text_color(move || theme().foreground),
            )
            .child(
                text(move || status_sig.get())
                    .text_color(move || theme().muted_foreground),
            )
            .child(
                text(move || format!("{}%  {}", pct_sig.get(), detail_sig.get()))
                    .text_color(move || theme().foreground),
            ),

        WindowMode::UninstallConfirm => view()
            .flex_1()
            .p_6()
            .gap_4()
            .bg(move || theme().background)
            .child(
                text("Uninstall Cherry Studio")
                    .text_color(move || theme().foreground),
            )
            .child(
                text("Your chats and settings are kept unless you choose to remove user data.")
                    .text_color(move || theme().muted_foreground),
            )
            .child(
                button()
                    .on_press(move || remove_data_sig.set(!remove_data_sig.get_untracked()))
                    .px_3()
                    .py_2()
                    .border_1()
                    .border_color(move || theme().border)
                    .rounded(move || theme().radius)
                    .child(
                        text(move || {
                            if remove_data_sig.get() {
                                "[x] Also remove user data and chats"
                            } else {
                                "[ ] Keep user data and chats"
                            }
                        })
                        .text_color(move || theme().foreground),
                    ),
            )
            .child(
                view()
                    .flex_row()
                    .justify_end()
                    .gap_2()
                    .child(
                        button()
                            .on_press(move || {
                                if let Ok(mut guard) = state_handle().lock() {
                                    guard.uninstall_choice = Some(UninstallChoice {
                                        confirmed: false,
                                        remove_user_data: false,
                                    });
                                }
                                std::process::exit(0);
                            })
                            .px_4()
                            .py_2()
                            .border_1()
                            .border_color(move || theme().border)
                            .rounded(move || theme().radius)
                            .child(text("Cancel").text_color(move || theme().foreground)),
                    )
                    .child(
                        button()
                            .on_press(move || {
                                if let Ok(mut guard) = state_handle().lock() {
                                    guard.uninstall_choice = Some(UninstallChoice {
                                        confirmed: true,
                                        remove_user_data: remove_data_sig.get_untracked(),
                                    });
                                }
                                std::process::exit(0);
                            })
                            .px_4()
                            .py_2()
                            .rounded(move || theme().radius)
                            .bg(move || theme().primary)
                            .child(text("Uninstall").text_color(move || theme().primary_foreground)),
                    ),
            ),
    };

    app_window().id("cherry-installer").content(body)
}

/// Launch the native `nsh` desktop window (Win32 + Direct2D on Windows).
pub fn launch_native_window(mode: WindowMode, title: &str, snapshot: UiSnapshot) {
    if let Ok(mut guard) = state_handle().lock() {
        guard.mode = mode;
        guard.snapshot = snapshot;
        guard.install_choice = None;
        guard.uninstall_choice = None;
        guard.cancelled = false;
    }

    let _ = platform::run_app(
        platform::AppSource::Rust(platform::Root::of::<InstallerApp>()),
        platform::AppOptions {
            title: title.to_owned(),
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            app_id: APP_ID.to_owned(),
            size: (520, 340),
            ..Default::default()
        },
    );
}

/// `UiHost` backed by the `longbridge/nsh` native UI state store, with automatic headless
/// fallback when running silently (e.g. `--silent` / `--stage` / CI).
pub struct NshUiHost {
    headless: bool,
    fallback: HeadlessUiHost,
}

impl NshUiHost {
    pub fn new(headless: bool) -> Self {
        Self {
            headless,
            fallback: HeadlessUiHost::default(),
        }
    }
}

impl UiHost for NshUiHost {
    fn on_progress(&self, event: ProgressEvent) {
        publish_progress(&event);
        self.fallback.on_progress(event);
    }

    fn prompt_install_options(&self, defaults: &InstallDefaults) -> Result<InstallChoice> {
        if self.headless {
            return self.fallback.prompt_install_options(defaults);
        }
        let snapshot = UiSnapshot {
            title: "Install Cherry Studio".to_string(),
            install_dir: defaults.install_dir.to_string_lossy().into_owned(),
            create_desktop_shortcut: defaults.create_desktop_shortcut,
            create_start_menu_shortcut: defaults.create_start_menu_shortcut,
            ..Default::default()
        };
        launch_native_window(WindowMode::SetupWizard, "Install Cherry Studio", snapshot);
        let guard = state_handle()
            .lock()
            .map_err(|_| InstallerError::Cancelled)?;
        if guard.cancelled {
            return Err(InstallerError::Cancelled);
        }
        guard
            .install_choice
            .clone()
            .ok_or(InstallerError::Cancelled)
    }

    fn prompt_blocking_processes(&self, processes: &[BlockingProcess]) -> Result<LockAction> {
        if self.headless {
            return self.fallback.prompt_blocking_processes(processes);
        }
        // Interactive retry prompt fallback until full Restart Manager dialog wiring lands.
        Ok(LockAction::Retry)
    }

    fn prompt_uninstall(&self, install_dir: &PathBuf) -> Result<UninstallChoice> {
        if self.headless {
            return self.fallback.prompt_uninstall(install_dir);
        }
        let snapshot = UiSnapshot {
            title: "Uninstall Cherry Studio".to_string(),
            install_dir: install_dir.to_string_lossy().into_owned(),
            ..Default::default()
        };
        launch_native_window(
            WindowMode::UninstallConfirm,
            "Uninstall Cherry Studio",
            snapshot,
        );
        let guard = state_handle()
            .lock()
            .map_err(|_| InstallerError::Cancelled)?;
        guard
            .uninstall_choice
            .ok_or(InstallerError::Cancelled)
    }

    fn show_error(&self, title: &str, message: &str) {
        self.fallback.show_error(title, message);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headless_nsh_ui_host_updates_shared_progress_snapshot() {
        let host = NshUiHost::new(true);
        host.on_progress(ProgressEvent {
            phase: ProgressPhase::Downloading,
            fraction: Some(0.5),
            message: "Downloading 2.3.1".to_string(),
            detail: Some("4.2 / 8.4 MB".to_string()),
        });
        let snap = state_handle().lock().unwrap().snapshot.clone();
        assert_eq!(snap.subtitle, "Downloading 2.3.1");
        assert!((snap.progress_fraction - 0.5).abs() < 0.01);
        assert!(!snap.is_error);
    }
}
