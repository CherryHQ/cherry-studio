//! Native pure-Rust UI built on stable `longbridge/nsh` (`0.11.1`, Win32 + Direct2D on Windows).
//!
//! All `nsh` imports are strictly isolated inside this crate behind the `installer_core::ui_contract::UiHost`
//! boundary so `installer-core` and `cherry-launcher` stay completely UI-agnostic.
//!
//! Note: `nsh-platform-windows` terminates the process when `run_app` finishes, so interactive
//! setup and uninstall flows run their confirmed work inside the SAME `nsh` session on a worker
//! thread (transitioning the window from Wizard/Confirm → Running Progress) before closing.

use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

#[cfg(any(target_os = "linux", target_os = "windows"))]
use installer_core::APP_ID;
use installer_core::error::{InstallerError, Result};
use installer_core::state::InstallScope;
use installer_core::ui_contract::{
    BlockingProcess, HeadlessUiHost, InstallChoice, InstallDefaults, LockAction, ProgressEvent,
    ProgressPhase, UiHost, UninstallChoice,
};
use nsh_base::{button, input, progress, theme};
use nsh_core::element::desktop::{main_window, window as app_window};
use nsh_core::prelude::*;

#[cfg(target_os = "linux")]
use nsh_platform_linux as platform;
#[cfg(target_os = "macos")]
use nsh_platform_macos as platform;
#[cfg(target_os = "windows")]
use nsh_platform_windows as platform;

type SetupWorkerFn = Box<dyn FnOnce(InstallChoice, &NshUiHost) -> Result<()> + Send>;
type UninstallWorkerFn = Box<dyn FnOnce(UninstallChoice, &NshUiHost) -> Result<()> + Send>;

#[derive(Debug, Clone, Copy)]
pub struct UiCopy {
    pub install_title: &'static str,
    pub install_subtitle: &'static str,
    pub install_location: &'static str,
    pub browse: &'static str,
    pub choose_folder_title: &'static str,
    pub desktop_shortcut: &'static str,
    pub start_menu_shortcut: &'static str,
    pub launch_after_install: &'static str,
    pub install_btn: &'static str,
    pub cancel_btn: &'static str,
    pub close_btn: &'static str,
    pub preparing: &'static str,
    pub blocking_title: &'static str,
    pub blocking_subtitle: &'static str,
    pub retry_btn: &'static str,
    pub force_close_btn: &'static str,
    pub uninstall_title: &'static str,
    pub uninstall_subtitle: &'static str,
    pub keep_user_data: &'static str,
    pub remove_user_data: &'static str,
    pub uninstall_btn: &'static str,
}

const COPY_EN: UiCopy = UiCopy {
    install_title: "Install Cherry Studio",
    install_subtitle: "Choose an installation directory. Updates reuse unchanged files automatically.",
    install_location: "Install Location",
    browse: "Browse...",
    choose_folder_title: "Select Cherry Studio Install Folder",
    desktop_shortcut: "Desktop shortcut",
    start_menu_shortcut: "Start Menu shortcut",
    launch_after_install: "Launch Cherry Studio after installation",
    install_btn: "Install",
    cancel_btn: "Cancel",
    close_btn: "Close",
    preparing: "Preparing...",
    blocking_title: "Close Running Applications",
    blocking_subtitle: "The following processes are locking Cherry Studio files:",
    retry_btn: "Retry",
    force_close_btn: "Force Close",
    uninstall_title: "Uninstall Cherry Studio",
    uninstall_subtitle: "Your chats and settings are kept unless you choose to remove user data.",
    keep_user_data: "Keep user data and chats",
    remove_user_data: "Also remove user data and chats",
    uninstall_btn: "Uninstall",
};

const COPY_ZH: UiCopy = UiCopy {
    install_title: "安装 Cherry Studio",
    install_subtitle: "选择安装目录。后续更新将自动复用未变更文件以提升更新速度。",
    install_location: "安装路径",
    browse: "浏览...",
    choose_folder_title: "选择 Cherry Studio 安装目录",
    desktop_shortcut: "创建桌面快捷方式",
    start_menu_shortcut: "创建开始菜单快捷方式",
    launch_after_install: "安装完成后启动 Cherry Studio",
    install_btn: "立即安装",
    cancel_btn: "取消",
    close_btn: "关闭",
    preparing: "正在准备...",
    blocking_title: "需要关闭正在运行的应用",
    blocking_subtitle: "以下进程正在占用 Cherry Studio 文件：",
    retry_btn: "重试",
    force_close_btn: "强制关闭",
    uninstall_title: "卸载 Cherry Studio",
    uninstall_subtitle: "默认保留您的聊天记录与配置，除非勾选一并删除用户数据。",
    keep_user_data: "保留用户数据与聊天记录",
    remove_user_data: "同时删除用户数据与聊天记录",
    uninstall_btn: "确认卸载",
};

pub fn copy_for_locale(tag: &str) -> UiCopy {
    if tag.to_ascii_lowercase().starts_with("zh") {
        COPY_ZH
    } else {
        COPY_EN
    }
}

fn detect_system_copy() -> UiCopy {
    for key in ["CHERRY_UI_LANG", "LC_ALL", "LANG"] {
        if let Ok(val) = std::env::var(key)
            && !val.trim().is_empty()
        {
            return copy_for_locale(&val);
        }
    }
    COPY_EN
}

#[derive(Debug, Clone)]
pub struct UiSnapshot {
    pub title: String,
    pub subtitle: String,
    pub progress_fraction: f32,
    pub indeterminate: bool,
    pub detail: String,
    pub is_error: bool,
    pub is_done: bool,
    pub install_dir: String,
    pub scope: InstallScope,
    pub create_desktop_shortcut: bool,
    pub create_start_menu_shortcut: bool,
    pub launch_after_install: bool,
    pub remove_user_data: bool,
    pub blocking_processes: Vec<BlockingProcess>,
}

impl Default for UiSnapshot {
    fn default() -> Self {
        let copy = detect_system_copy();
        Self {
            title: "Cherry Studio".to_string(),
            subtitle: copy.preparing.to_string(),
            progress_fraction: 0.0,
            indeterminate: true,
            detail: String::new(),
            is_error: false,
            is_done: false,
            install_dir: String::new(),
            scope: InstallScope::PerUser,
            create_desktop_shortcut: true,
            create_start_menu_shortcut: true,
            launch_after_install: true,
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
    window_active: bool,
    snapshot: UiSnapshot,
    setup_worker: Option<SetupWorkerFn>,
    uninstall_worker: Option<UninstallWorkerFn>,
    lock_action: Option<LockAction>,
    outcome_ok: bool,
}

static SHARED_STATE: OnceLock<Arc<(Mutex<SharedUiState>, Condvar)>> = OnceLock::new();

fn state_handle() -> &'static Arc<(Mutex<SharedUiState>, Condvar)> {
    SHARED_STATE.get_or_init(|| {
        Arc::new((
            Mutex::new(SharedUiState {
                mode: WindowMode::UpdateProgress,
                window_active: false,
                snapshot: UiSnapshot::default(),
                setup_worker: None,
                uninstall_worker: None,
                lock_action: None,
                outcome_ok: true,
            }),
            Condvar::new(),
        ))
    })
}

/// Update the live snapshot rendered by the `nsh` progress window.
pub fn publish_progress(event: &ProgressEvent) {
    let (lock, _cvar) = &**state_handle();
    if let Ok(mut guard) = lock.lock() {
        guard.snapshot.subtitle = event.message.clone();
        guard.snapshot.detail = event.detail.clone().unwrap_or_default();
        match event.fraction {
            Some(f) => {
                guard.snapshot.progress_fraction = f.clamp(0.0, 1.0);
                guard.snapshot.indeterminate = false;
            }
            None => {
                guard.snapshot.indeterminate = true;
            }
        }
        guard.snapshot.is_error = event.phase == ProgressPhase::Failed;
        guard.snapshot.is_done = event.phase == ProgressPhase::Completed;
    }
}

/// Resolve an active Restart Manager blocking-process prompt from the UI thread.
pub fn submit_lock_action(action: LockAction) {
    let (lock, cvar) = &**state_handle();
    if let Ok(mut guard) = lock.lock() {
        guard.lock_action = Some(action);
        guard.snapshot.blocking_processes.clear();
        cvar.notify_all();
    }
}

fn format_blocking_summary(processes: &[BlockingProcess]) -> String {
    processes
        .iter()
        .map(|p| format!("{} (PID {})", p.name, p.pid))
        .collect::<Vec<_>>()
        .join(", ")
}

fn finish_worker_result(res: Result<()>, host: &NshUiHost) {
    let (lock, _) = &**state_handle();
    match res {
        Ok(()) => {
            if let Ok(mut guard) = lock.lock() {
                guard.outcome_ok = true;
                guard.snapshot.is_done = true;
            }
        }
        Err(err) => {
            if let Ok(mut guard) = lock.lock() {
                guard.outcome_ok = false;
            }
            host.on_progress(ProgressEvent {
                phase: ProgressPhase::Failed,
                fraction: Some(1.0),
                message: err.to_string(),
                detail: None,
                transferred_bytes: None,
                total_bytes: None,
            });
        }
    }
}

/// Root `nsh` component rendering the active Cherry Studio installer / updater / uninstaller screen.
#[component]
pub fn InstallerApp() -> impl IntoElement {
    let copy = {
        let loc = locale();
        let detected = loc.language();
        if detected.is_empty() {
            detect_system_copy()
        } else {
            copy_for_locale(detected)
        }
    };

    let (initial_mode, initial_snap) = {
        let (lock, _) = &**state_handle();
        lock.lock()
            .map(|s| (s.mode, s.snapshot.clone()))
            .unwrap_or((WindowMode::UpdateProgress, UiSnapshot::default()))
    };

    let mode_sig = signal(initial_mode);
    let dir_sig = signal(initial_snap.install_dir.clone());
    let scope_val = initial_snap.scope;
    let desktop_sig = signal(initial_snap.create_desktop_shortcut);
    let start_menu_sig = signal(initial_snap.create_start_menu_shortcut);
    let launch_sig = signal(initial_snap.launch_after_install);
    let remove_data_sig = signal(initial_snap.remove_user_data);

    let title_sig = signal(initial_snap.title.clone());
    let status_sig = signal(initial_snap.subtitle.clone());
    let detail_sig = signal(initial_snap.detail.clone());
    let pct_sig = signal((initial_snap.progress_fraction * 100.0).clamp(0.0, 100.0));
    let indeterminate_sig = signal(initial_snap.indeterminate);
    let error_sig = signal(initial_snap.is_error);
    let blocking_text_sig = signal(format_blocking_summary(&initial_snap.blocking_processes));
    let has_blocking_sig = signal(!initial_snap.blocking_processes.is_empty());
    let close_scheduled = signal(false);

    // Poll shared worker state whenever the window is in UpdateProgress mode.
    let _poller = set_interval(Duration::from_millis(60), move || {
        if mode_sig.get_untracked() != WindowMode::UpdateProgress {
            return;
        }
        let (lock, _) = &**state_handle();
        if let Ok(guard) = lock.lock() {
            let s = &guard.snapshot;
            title_sig.set(s.title.clone());
            status_sig.set(s.subtitle.clone());
            detail_sig.set(s.detail.clone());
            pct_sig.set((s.progress_fraction * 100.0).clamp(0.0, 100.0));
            indeterminate_sig.set(s.indeterminate);
            error_sig.set(s.is_error);
            has_blocking_sig.set(!s.blocking_processes.is_empty());
            blocking_text_sig.set(format_blocking_summary(&s.blocking_processes));

            if s.is_done && !s.is_error && !close_scheduled.get_untracked() {
                close_scheduled.set(true);
                let _ = set_timeout(Duration::from_millis(350), || {
                    main_window().close();
                });
            }
        }
    });

    let body = move || match mode_sig.get() {
        WindowMode::SetupWizard => view()
            .flex_1()
            .p_6()
            .gap_4()
            .bg(move || theme().background)
            .child(text(copy.install_title).text_color(move || theme().foreground))
            .child(text(copy.install_subtitle).text_color(move || theme().muted_foreground))
            .child(
                view()
                    .gap_2()
                    .child(text(copy.install_location).text_color(move || theme().foreground))
                    .child(
                        view()
                            .flex_row()
                            .gap_2()
                            .child(
                                input()
                                    .flex_1()
                                    .value(move || dir_sig.get())
                                    .on_change(move |v: &str| dir_sig.set(v.to_owned()))
                                    .placeholder("C:\\Users\\...\\Cherry Studio")
                                    .px_3()
                                    .py_2()
                                    .border_1()
                                    .border_color(move || theme().input)
                                    .rounded(move || theme().radius)
                                    .text_color(move || theme().foreground),
                            )
                            .child(
                                button()
                                    .on_press(move || {
                                        let current_dir = PathBuf::from(dir_sig.get_untracked());
                                        let dialog_title = copy.choose_folder_title;
                                        let _ = spawn(async move {
                                            let mut dlg = file_dialog().title(dialog_title);
                                            if current_dir.is_dir() {
                                                dlg = dlg.directory(current_dir);
                                            } else if let Some(parent) = current_dir.parent()
                                                && parent.is_dir()
                                            {
                                                dlg = dlg.directory(parent.to_path_buf());
                                            }
                                            if let Ok(Some(picked)) = dlg.open_folder().await {
                                                dir_sig.set(picked.to_string_lossy().into_owned());
                                            }
                                        });
                                    })
                                    .px_3()
                                    .py_2()
                                    .border_1()
                                    .border_color(move || theme().border)
                                    .rounded(move || theme().radius)
                                    .child(text(copy.browse).text_color(move || theme().foreground)),
                            ),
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
                                    let mark = if desktop_sig.get() { "[x]" } else { "[ ]" };
                                    format!("{mark} {}", copy.desktop_shortcut)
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
                                    let mark = if start_menu_sig.get() { "[x]" } else { "[ ]" };
                                    format!("{mark} {}", copy.start_menu_shortcut)
                                })
                                .text_color(move || theme().foreground),
                            ),
                    ),
            )
            .child(
                button()
                    .on_press(move || launch_sig.set(!launch_sig.get_untracked()))
                    .px_3()
                    .py_2()
                    .border_1()
                    .border_color(move || theme().border)
                    .rounded(move || theme().radius)
                    .child(
                        text(move || {
                            let mark = if launch_sig.get() { "[x]" } else { "[ ]" };
                            format!("{mark} {}", copy.launch_after_install)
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
                            .on_press(move || main_window().close())
                            .px_4()
                            .py_2()
                            .border_1()
                            .border_color(move || theme().border)
                            .rounded(move || theme().radius)
                            .child(text(copy.cancel_btn).text_color(move || theme().foreground)),
                    )
                    .child(
                        button()
                            .on_press(move || {
                                let choice = InstallChoice {
                                    install_dir: PathBuf::from(dir_sig.get_untracked()),
                                    scope: scope_val,
                                    create_desktop_shortcut: desktop_sig.get_untracked(),
                                    create_start_menu_shortcut: start_menu_sig.get_untracked(),
                                    launch_after_install: launch_sig.get_untracked(),
                                };
                                let worker = {
                                    let (lock, _) = &**state_handle();
                                    lock.lock().ok().and_then(|mut g| {
                                        g.mode = WindowMode::UpdateProgress;
                                        g.snapshot.subtitle = copy.preparing.to_string();
                                        g.snapshot.is_done = false;
                                        g.snapshot.is_error = false;
                                        g.setup_worker.take()
                                    })
                                };
                                mode_sig.set(WindowMode::UpdateProgress);
                                if let Some(run_fn) = worker {
                                    std::thread::spawn(move || {
                                        let host = NshUiHost::new(false);
                                        let res = run_fn(choice, &host);
                                        finish_worker_result(res, &host);
                                    });
                                } else {
                                    main_window().close();
                                }
                            })
                            .px_4()
                            .py_2()
                            .rounded(move || theme().radius)
                            .bg(move || theme().primary)
                            .child(
                                text(copy.install_btn)
                                    .text_color(move || theme().primary_foreground),
                            ),
                    ),
            ),

        WindowMode::UpdateProgress => view()
            .flex_1()
            .p_6()
            .gap_4()
            .justify_center()
            .bg(move || theme().background)
            .child(text(move || title_sig.get()).text_color(move || theme().foreground))
            .child(text(move || status_sig.get()).text_color(move || theme().muted_foreground))
            .child(
                progress()
                    .value(move || pct_sig.get())
                    .indeterminate(move || indeterminate_sig.get())
                    .track_class("h-2 w-full rounded bg-secondary overflow-hidden")
                    .indicator_class("h-full bg-primary"),
            )
            .child(
                text(move || {
                    let detail = detail_sig.get();
                    if detail.is_empty() {
                        format!("{:.0}%", pct_sig.get())
                    } else {
                        format!("{:.0}%  {detail}", pct_sig.get())
                    }
                })
                .text_color(move || theme().foreground),
            )
            .child(when(move || has_blocking_sig.get(), move || {
                view()
                    .gap_2()
                    .p_3()
                    .border_1()
                    .border_color(move || theme().border)
                    .rounded(move || theme().radius)
                    .child(text(copy.blocking_subtitle).text_color(move || theme().foreground))
                    .child(
                        text(move || blocking_text_sig.get())
                            .text_color(move || theme().muted_foreground),
                    )
                    .child(
                        view()
                            .flex_row()
                            .justify_end()
                            .gap_2()
                            .child(
                                button()
                                    .on_press(move || submit_lock_action(LockAction::Cancel))
                                    .px_3()
                                    .py_1()
                                    .border_1()
                                    .border_color(move || theme().border)
                                    .rounded(move || theme().radius)
                                    .child(
                                        text(copy.cancel_btn)
                                            .text_color(move || theme().foreground),
                                    ),
                            )
                            .child(
                                button()
                                    .on_press(move || submit_lock_action(LockAction::ForceClose))
                                    .px_3()
                                    .py_1()
                                    .border_1()
                                    .border_color(move || theme().border)
                                    .rounded(move || theme().radius)
                                    .child(
                                        text(copy.force_close_btn)
                                            .text_color(move || theme().foreground),
                                    ),
                            )
                            .child(
                                button()
                                    .on_press(move || submit_lock_action(LockAction::Retry))
                                    .px_3()
                                    .py_1()
                                    .rounded(move || theme().radius)
                                    .bg(move || theme().primary)
                                    .child(
                                        text(copy.retry_btn)
                                            .text_color(move || theme().primary_foreground),
                                    ),
                            ),
                    )
            }))
            .child(when(move || error_sig.get(), move || {
                view().flex_row().justify_end().child(
                    button()
                        .on_press(move || main_window().close())
                        .px_4()
                        .py_2()
                        .rounded(move || theme().radius)
                        .bg(move || theme().primary)
                        .child(
                            text(copy.close_btn).text_color(move || theme().primary_foreground),
                        ),
                )
            })),

        WindowMode::UninstallConfirm => view()
            .flex_1()
            .p_6()
            .gap_4()
            .bg(move || theme().background)
            .child(text(copy.uninstall_title).text_color(move || theme().foreground))
            .child(text(copy.uninstall_subtitle).text_color(move || theme().muted_foreground))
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
                                format!("[x] {}", copy.remove_user_data)
                            } else {
                                format!("[ ] {}", copy.keep_user_data)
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
                            .on_press(move || main_window().close())
                            .px_4()
                            .py_2()
                            .border_1()
                            .border_color(move || theme().border)
                            .rounded(move || theme().radius)
                            .child(text(copy.cancel_btn).text_color(move || theme().foreground)),
                    )
                    .child(
                        button()
                            .on_press(move || {
                                let choice = UninstallChoice {
                                    confirmed: true,
                                    remove_user_data: remove_data_sig.get_untracked(),
                                };
                                let worker = {
                                    let (lock, _) = &**state_handle();
                                    lock.lock().ok().and_then(|mut g| {
                                        g.mode = WindowMode::UpdateProgress;
                                        g.snapshot.subtitle = copy.preparing.to_string();
                                        g.snapshot.is_done = false;
                                        g.snapshot.is_error = false;
                                        g.uninstall_worker.take()
                                    })
                                };
                                mode_sig.set(WindowMode::UpdateProgress);
                                if let Some(run_fn) = worker {
                                    std::thread::spawn(move || {
                                        let host = NshUiHost::new(false);
                                        let res = run_fn(choice, &host);
                                        finish_worker_result(res, &host);
                                    });
                                } else {
                                    main_window().close();
                                }
                            })
                            .px_4()
                            .py_2()
                            .rounded(move || theme().radius)
                            .bg(move || theme().primary)
                            .child(
                                text(copy.uninstall_btn)
                                    .text_color(move || theme().primary_foreground),
                            ),
                    ),
            ),
    };

    app_window().id("cherry-installer").content(body)
}

fn launch_native_window(mode: WindowMode, title: &str, snapshot: UiSnapshot) -> bool {
    let (lock, cvar) = &**state_handle();
    if let Ok(mut guard) = lock.lock() {
        guard.mode = mode;
        guard.window_active = true;
        guard.snapshot = snapshot;
        guard.lock_action = None;
        guard.outcome_ok = true;
    }

    let _ = platform::run_app(
        platform::AppSource::Rust(platform::Root::of::<InstallerApp>()),
        platform::AppOptions {
            title: title.to_owned(),
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            app_id: APP_ID.to_owned(),
            size: (540, 360),
            ..Default::default()
        },
    );

    if let Ok(mut guard) = lock.lock() {
        guard.window_active = false;
        if guard.lock_action.is_none() && !guard.snapshot.blocking_processes.is_empty() {
            guard.lock_action = Some(LockAction::Cancel);
            guard.snapshot.blocking_processes.clear();
            cvar.notify_all();
        }
        return guard.outcome_ok;
    }
    true
}

/// Run the Setup Wizard and execute `on_confirm` inside the same `nsh` app session so Windows'
/// `nsh-platform-windows` process exit at window teardown happens only AFTER installation finishes.
pub fn run_setup_wizard_and_install<F>(
    defaults: InstallDefaults,
    headless: bool,
    on_confirm: F,
) -> Result<()>
where
    F: FnOnce(InstallChoice, &NshUiHost) -> Result<()> + Send + 'static,
{
    if headless {
        let host = NshUiHost::new(true);
        let choice = InstallChoice {
            install_dir: defaults.install_dir,
            scope: defaults.scope,
            create_desktop_shortcut: defaults.create_desktop_shortcut,
            create_start_menu_shortcut: defaults.create_start_menu_shortcut,
            launch_after_install: defaults.launch_after_install,
        };
        return on_confirm(choice, &host);
    }

    let copy = detect_system_copy();
    let snapshot = UiSnapshot {
        title: copy.install_title.to_string(),
        install_dir: defaults.install_dir.to_string_lossy().into_owned(),
        scope: defaults.scope,
        create_desktop_shortcut: defaults.create_desktop_shortcut,
        create_start_menu_shortcut: defaults.create_start_menu_shortcut,
        launch_after_install: defaults.launch_after_install,
        ..Default::default()
    };
    {
        let (lock, _) = &**state_handle();
        if let Ok(mut guard) = lock.lock() {
            guard.setup_worker = Some(Box::new(on_confirm));
        }
    }
    let ok = launch_native_window(WindowMode::SetupWizard, copy.install_title, snapshot);
    if ok {
        Ok(())
    } else {
        Err(InstallerError::Cancelled)
    }
}

/// Run the Uninstall confirmation dialog and execute `on_confirm` inside the same `nsh` session.
pub fn run_uninstall_flow<F>(install_dir: PathBuf, headless: bool, on_confirm: F) -> Result<()>
where
    F: FnOnce(UninstallChoice, &NshUiHost) -> Result<()> + Send + 'static,
{
    if headless {
        let host = NshUiHost::new(true);
        return on_confirm(
            UninstallChoice {
                confirmed: true,
                remove_user_data: false,
            },
            &host,
        );
    }

    let copy = detect_system_copy();
    let snapshot = UiSnapshot {
        title: copy.uninstall_title.to_string(),
        install_dir: install_dir.to_string_lossy().into_owned(),
        ..Default::default()
    };
    {
        let (lock, _) = &**state_handle();
        if let Ok(mut guard) = lock.lock() {
            guard.uninstall_worker = Some(Box::new(on_confirm));
        }
    }
    let ok = launch_native_window(WindowMode::UninstallConfirm, copy.uninstall_title, snapshot);
    if ok {
        Ok(())
    } else {
        Err(InstallerError::Cancelled)
    }
}

/// Run a fallible update workflow on a worker thread while streaming live progress into a native
/// `nsh` progress window (or inline when `headless` is true).
pub fn run_with_progress_window<T, F>(title: &str, headless: bool, work: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce(&NshUiHost) -> Result<T> + Send + 'static,
{
    if headless {
        let host = NshUiHost::new(true);
        return work(&host);
    }

    let copy = detect_system_copy();
    let initial = UiSnapshot {
        title: title.to_string(),
        subtitle: copy.preparing.to_string(),
        ..Default::default()
    };
    let result_slot: Arc<Mutex<Option<Result<T>>>> = Arc::new(Mutex::new(None));
    let worker_slot = Arc::clone(&result_slot);

    let handle = std::thread::spawn(move || {
        let host = NshUiHost::new(false);
        let outcome = work(&host);
        if let Err(ref err) = outcome {
            host.on_progress(ProgressEvent {
                phase: ProgressPhase::Failed,
                fraction: Some(1.0),
                message: err.to_string(),
                detail: None,
                transferred_bytes: None,
                total_bytes: None,
            });
        }
        if let Ok(mut slot) = worker_slot.lock() {
            *slot = Some(outcome);
        }
    });

    launch_native_window(WindowMode::UpdateProgress, title, initial);
    let _ = handle.join();

    result_slot
        .lock()
        .ok()
        .and_then(|mut s| s.take())
        .unwrap_or(Err(InstallerError::Cancelled))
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
        self.fallback.prompt_install_options(defaults)
    }

    fn prompt_blocking_processes(&self, processes: &[BlockingProcess]) -> Result<LockAction> {
        if self.headless {
            return self.fallback.prompt_blocking_processes(processes);
        }
        let (lock, cvar) = &**state_handle();
        let in_live_window = lock.lock().map(|g| g.window_active).unwrap_or(false);
        if !in_live_window {
            return self.fallback.prompt_blocking_processes(processes);
        }

        let mut guard = lock.lock().map_err(|_| InstallerError::Cancelled)?;
        guard.lock_action = None;
        guard.snapshot.blocking_processes = processes.to_vec();
        while guard.lock_action.is_none() && guard.window_active {
            guard = cvar.wait(guard).map_err(|_| InstallerError::Cancelled)?;
        }
        Ok(guard.lock_action.take().unwrap_or(LockAction::Cancel))
    }

    fn prompt_uninstall(&self, install_dir: &PathBuf) -> Result<UninstallChoice> {
        self.fallback.prompt_uninstall(install_dir)
    }

    fn show_error(&self, title: &str, message: &str) {
        publish_progress(&ProgressEvent {
            phase: ProgressPhase::Failed,
            fraction: Some(1.0),
            message: title.to_string(),
            detail: Some(message.to_string()),
            transferred_bytes: None,
            total_bytes: None,
        });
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
            transferred_bytes: Some(4_200_000),
            total_bytes: Some(8_400_000),
        });
        let (lock, _) = &**state_handle();
        let snap = lock.lock().unwrap().snapshot.clone();
        assert_eq!(snap.subtitle, "Downloading 2.3.1");
        assert!((snap.progress_fraction - 0.5).abs() < 0.01);
        assert!(!snap.is_error);
    }

    #[test]
    fn selects_chinese_and_english_copy_by_locale_tag() {
        assert_eq!(copy_for_locale("zh-CN").install_btn, "立即安装");
        assert_eq!(copy_for_locale("zh_Hans").force_close_btn, "强制关闭");
        assert_eq!(copy_for_locale("en-US").install_btn, "Install");
    }

    #[test]
    fn headless_setup_and_uninstall_flows_execute_confirmation_callbacks() {
        let defaults = InstallDefaults {
            install_dir: PathBuf::from("/tmp/cherry-test"),
            scope: InstallScope::PerUser,
            create_desktop_shortcut: true,
            create_start_menu_shortcut: true,
            launch_after_install: false,
        };
        let ran_install = Arc::new(Mutex::new(false));
        let flag = Arc::clone(&ran_install);
        run_setup_wizard_and_install(defaults, true, move |choice, _ui| {
            assert_eq!(choice.install_dir, PathBuf::from("/tmp/cherry-test"));
            *flag.lock().unwrap() = true;
            Ok(())
        })
        .unwrap();
        assert!(*ran_install.lock().unwrap());

        let ran_uninstall = Arc::new(Mutex::new(false));
        let uflag = Arc::clone(&ran_uninstall);
        run_uninstall_flow(PathBuf::from("/tmp/cherry-test"), true, move |choice, _ui| {
            assert!(choice.confirmed);
            *uflag.lock().unwrap() = true;
            Ok(())
        })
        .unwrap();
        assert!(*ran_uninstall.lock().unwrap());
    }

    #[test]
    fn blocking_process_prompt_unblocks_worker_when_ui_submits_action() {
        let (lock, _) = &**state_handle();
        {
            let mut guard = lock.lock().unwrap();
            guard.window_active = true;
            guard.lock_action = None;
            guard.snapshot.blocking_processes.clear();
        }

        let worker = std::thread::spawn(|| {
            let host = NshUiHost::new(false);
            host.prompt_blocking_processes(&[BlockingProcess {
                pid: 4242,
                name: "Cherry Studio.exe".to_string(),
            }])
        });

        for _ in 0..50 {
            if !lock.lock().unwrap().snapshot.blocking_processes.is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        submit_lock_action(LockAction::ForceClose);

        let action = worker.join().unwrap().unwrap();
        assert_eq!(action, LockAction::ForceClose);
        lock.lock().unwrap().window_active = false;
    }
}
