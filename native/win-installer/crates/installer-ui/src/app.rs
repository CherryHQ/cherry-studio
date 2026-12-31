use std::path::{Path, PathBuf};
use std::time::Duration;

use installer_core::APP_NAME;
use installer_core::win_shell::looks_like_cherry_install;
use nsh_core::desktop::WindowAttributes;
use nsh_core::element::desktop::{current_window, title_bar, window};
use nsh_core::prelude::*;
use nsh_shadcn::{self as ui, ButtonSize, ButtonVariant, IconName};
use serde_json::{Value, json};

use crate::OperationKind;
use crate::i18n::{Locale, ProgressPhaseKey};
use crate::icon_data::CHERRY_ICON_DATA_URI;

fn cls(s: &'static str) -> Option<SharedString> {
    Some(SharedString::from(s))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewMode {
    Setup,
    Custom,
    Progress,
    Uninstall,
}

impl ViewMode {
    fn from_str(raw: &str) -> Self {
        match raw {
            "custom" => Self::Custom,
            "progress" => Self::Progress,
            "uninstall" => Self::Uninstall,
            _ => Self::Setup,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScopeKind {
    PerUser,
    PerMachine,
}

impl ScopeKind {
    fn from_str(raw: &str) -> Self {
        if raw == "per_machine" {
            Self::PerMachine
        } else {
            Self::PerUser
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::PerUser => "per_user",
            Self::PerMachine => "per_machine",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BlockingProc {
    pid: u32,
    name: String,
}

#[derive(Debug, Clone)]
pub struct InitialUiProps {
    pub mode: String,
    pub operation: String,
    pub locale: String,
    pub version: String,
    pub install_dir: String,
    pub default_per_user_dir: String,
    pub default_per_machine_dir: String,
    pub scope: String,
    pub create_desktop_shortcut: bool,
    pub create_start_menu_shortcut: bool,
    pub launch_after_install: bool,
}

impl Default for InitialUiProps {
    fn default() -> Self {
        Self {
            mode: "setup".into(),
            operation: "install".into(),
            locale: "zh".into(),
            version: String::new(),
            install_dir: String::new(),
            default_per_user_dir: String::new(),
            default_per_machine_dir: String::new(),
            scope: "per_user".into(),
            create_desktop_shortcut: true,
            create_start_menu_shortcut: true,
            launch_after_install: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Props)]
pub struct InstallerRootProps {
    pub mode: Prop<SharedString>,
    pub operation: Prop<SharedString>,
    pub locale: Prop<SharedString>,
    pub version: Prop<SharedString>,
    pub install_dir: Prop<SharedString>,
    pub default_per_user_dir: Prop<SharedString>,
    pub default_per_machine_dir: Prop<SharedString>,
    pub scope: Prop<SharedString>,
    pub create_desktop_shortcut: Prop<bool>,
    pub create_start_menu_shortcut: Prop<bool>,
    pub launch_after_install: Prop<bool>,
}

impl From<InitialUiProps> for InstallerRootProps {
    fn from(v: InitialUiProps) -> Self {
        Self {
            mode: Prop::from(SharedString::from(v.mode)),
            operation: Prop::from(SharedString::from(v.operation)),
            locale: Prop::from(SharedString::from(v.locale)),
            version: Prop::from(SharedString::from(v.version)),
            install_dir: Prop::from(SharedString::from(v.install_dir)),
            default_per_user_dir: Prop::from(SharedString::from(v.default_per_user_dir)),
            default_per_machine_dir: Prop::from(SharedString::from(v.default_per_machine_dir)),
            scope: Prop::from(SharedString::from(v.scope)),
            create_desktop_shortcut: Prop::from(v.create_desktop_shortcut),
            create_start_menu_shortcut: Prop::from(v.create_start_menu_shortcut),
            launch_after_install: Prop::from(v.launch_after_install),
        }
    }
}

#[derive(Clone, Copy)]
enum BrandSize {
    Sm,
    Md,
    Lg,
}

fn nearest_existing_dir(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut candidate = PathBuf::from(trimmed);
    loop {
        if candidate.is_dir() {
            return Some(candidate);
        }
        if !candidate.pop() {
            return None;
        }
    }
}

/// Normalize a folder chosen via the native folder picker (`Browse...`) following Windows
/// installer conventions: append `\Cherry Studio` unless the selected folder is already named
/// `Cherry Studio` or contains an existing Cherry Studio installation.
pub(crate) fn normalize_browsed_install_dir(picked: &Path) -> PathBuf {
    if looks_like_cherry_install(picked) {
        return picked.to_path_buf();
    }
    if picked
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case(APP_NAME))
    {
        return picked.to_path_buf();
    }
    picked.join(APP_NAME)
}

/// Insert zero-width break opportunities after path separators so long Windows paths wrap
/// cleanly inside compact Alert boxes instead of overflowing past the right border.
fn soft_wrap_paths(message: &str) -> String {
    let mut out = String::with_capacity(message.len() + 16);
    for ch in message.chars() {
        out.push(ch);
        if matches!(ch, '\\' | '/') {
            out.push('\u{200B}');
        }
    }
    out
}

/// Immersive top chrome strip: draggable across empty space (`.window_drag(true)`), keeping
/// interactive controls clear of Windows top-right minimize/close buttons and macOS traffic lights.
fn immersive_header_bar(
    left: impl IntoElement + 'static,
    right: impl IntoElement + 'static,
) -> impl IntoElement {
    let insets = title_bar();
    let pad_left = insets.left.0.max(20.0);
    // Windows hidden title bar with maximizable=false renders 2 caption buttons (2 * 46 = 92pt).
    let min_right = if cfg!(windows) { 96.0 } else { 20.0 };
    let pad_right = insets.right.0.max(min_right);

    view()
        .window_drag(true)
        .app_class(cls("h-10 w-full flex-row items-center justify-between shrink-0"))
        .pl(px(pad_left))
        .pr(px(pad_right))
        .child(view().window_drag(false).child(left))
        .child(view().window_drag(false).child(right))
}

/// Flex-based destructive callout (`flex-1 min-w-0 overflow-hidden`) matching shadcn Alert tokens
/// without CSS Grid `1fr` horizontal overflow on long Windows paths.
fn destructive_callout<F1, F2, E>(
    icon_name: IconName,
    title: F1,
    description: F2,
    extra: Option<E>,
) -> impl IntoElement
where
    F1: Fn() -> SharedString + 'static,
    F2: Fn() -> SharedString + 'static,
    E: IntoElement + 'static,
{
    let mut body = view()
        .app_class(cls("flex-1 min-w-0 gap-1"))
        .child(text(title).app_class(cls("text-sm font-medium tracking-tight text-destructive")))
        .child(text(description).app_class(cls("text-xs text-destructive/90 leading-relaxed")));
    if let Some(extra_el) = extra {
        body = body.child(extra_el);
    }

    view()
        .role(AccessibilityRole::Alert)
        .app_class(cls(
            "flex-row items-start gap-3 w-full rounded-lg border border-destructive/30 bg-card px-4 py-3 overflow-hidden",
        ))
        .child(ui::icon(icon_name).app_class(cls("size-4 shrink-0 mt-0.5 text-destructive")))
        .child(body)
}

fn cherry_brand_mark(size: BrandSize) -> impl IntoElement {
    let dim = match size {
        BrandSize::Sm => "w-9 h-9",
        BrandSize::Md => "w-11 h-11",
        BrandSize::Lg => "w-16 h-16",
    };
    image(CHERRY_ICON_DATA_URI).app_class(cls(dim))
}

fn cherry_progress_bar(pct: Signal<u8>, is_error: Signal<bool>) -> impl IntoElement {
    nsh_base::progress()
        .value(move || pct.get() as f32)
        .app_class(cls(
            "relative h-1.5 w-full overflow-hidden rounded-full bg-muted",
        ))
        .track_class(cls("h-full w-full"))
        .indicator_class(move || {
            Some(SharedString::from(if is_error.get() {
                "h-full bg-destructive transition-all"
            } else {
                "h-full bg-[#EA5E5D] transition-all"
            }))
        })
}

fn parse_operation(raw: &str) -> OperationKind {
    match raw {
        "update" => OperationKind::Update,
        "migrate" => OperationKind::Migrate,
        "uninstall" => OperationKind::Uninstall,
        _ => OperationKind::Install,
    }
}

fn window_title_for(
    mode: ViewMode,
    locale: Locale,
    operation: OperationKind,
    is_done: bool,
    is_error: bool,
) -> &'static str {
    let c = locale.copy();
    match mode {
        ViewMode::Setup => c.welcome_title,
        ViewMode::Custom => c.custom_title,
        ViewMode::Uninstall => c.uninstall_title,
        ViewMode::Progress => {
            if is_error {
                c.progress_fail_title(locale, operation)
            } else if is_done {
                c.progress_done_title(locale, operation)
            } else {
                c.progress_title(locale, operation)
            }
        }
    }
}

/// Top-level desktop root declaring the main window and applying the Cherry/shadcn theme.
#[component]
pub fn InstallerRoot(props: InstallerRootProps, _cx: Scope<NoEvent>) -> impl IntoElement {
    ui::theme::ThemeConfig::default().apply();

    let body_props = props.clone();
    if os().is_desktop() {
        window()
            .id("main")
            .content(move || InstallerApp::element(body_props.clone()))
            .into_element()
    } else {
        InstallerApp::element(body_props).into_element()
    }
}

#[component]
fn InstallerApp(props: InstallerRootProps, _cx: Scope<NoEvent>) -> impl IntoElement {
    let initial_mode = ViewMode::from_str(&props.mode.get());
    let initial_op = parse_operation(&props.operation.get());
    let initial_locale = Locale::from_code(&props.locale.get());
    let version = props.version.get().to_string();
    let default_per_user = props.default_per_user_dir.get().to_string();
    let default_per_machine = props.default_per_machine_dir.get().to_string();

    let mode = signal(initial_mode);
    let operation = signal(initial_op);
    let locale = signal(initial_locale);

    let initial_dir = props.install_dir.get().to_string();
    let is_custom_initial = !initial_dir.is_empty()
        && !initial_dir.eq_ignore_ascii_case(&default_per_user)
        && !initial_dir.eq_ignore_ascii_case(&default_per_machine);
    let install_dir = signal(initial_dir);
    let custom_dir_edited = signal(is_custom_initial);
    let scope = signal(ScopeKind::from_str(&props.scope.get()));
    let create_desktop = signal(props.create_desktop_shortcut.get());
    let create_start_menu = signal(props.create_start_menu_shortcut.get());
    let launch_after = signal(props.launch_after_install.get());
    let remove_user_data = signal(false);

    let phase = signal(ProgressPhaseKey::Preparing);
    let progress_pct = signal::<u8>(if initial_mode == ViewMode::Progress {
        12
    } else {
        0
    });
    let is_done = signal(false);
    let is_error = signal(false);
    let error_message = signal(String::new());
    let blocking_processes = signal::<Vec<BlockingProc>>(Vec::new());
    let auto_close_armed = signal(false);

    // Keep native window title synced with active route, language, and outcome.
    if os().is_desktop() {
        let main_win = current_window();
        let win_for_title = main_win.clone();
        effect(move || {
            let next_title = window_title_for(
                mode.get(),
                locale.get(),
                operation.get(),
                is_done.get(),
                is_error.get(),
            );
            let mut attrs = WindowAttributes::default();
            attrs.title = Some(next_title.to_string());
            win_for_title.set(attrs);
        });

        main_win.on_close_press(move |_| {
            let active_progress = mode.get() == ViewMode::Progress && !is_done.get() && !is_error.get();
            if active_progress {
                return;
            }
            if mode.get() == ViewMode::Progress {
                host_post("close", json!({ "ok": is_done.get() }));
            } else {
                host_post("cancel", json!({}));
            }
        });
    }

    // Subscribe to live worker progress and blocking-process events over HostChannel.
    on_host_event("progress", move |data: &Value| {
        if let Some(p) = data.get("phase").and_then(Value::as_str) {
            phase.set(ProgressPhaseKey::from_str(p));
        }

        let err_flag = data
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let done_flag = data
            .get("isDone")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        if !err_flag
            && let Some(frac) = data.get("fraction").and_then(Value::as_f64)
        {
            let pct = (frac.clamp(0.0, 1.0) * 100.0).round() as u8;
            progress_pct.set(pct);
        }

        if let Some(arr) = data.get("blockingProcesses").and_then(Value::as_array) {
            let procs = arr
                .iter()
                .filter_map(|item| {
                    let pid = item.get("pid")?.as_u64()? as u32;
                    let name = item.get("name")?.as_str()?.to_string();
                    Some(BlockingProc { pid, name })
                })
                .collect();
            blocking_processes.set(procs);
        } else {
            blocking_processes.set(Vec::new());
        }

        if err_flag {
            is_error.set(true);
            is_done.set(false);
            let msg = data
                .get("detail")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| data.get("message").and_then(Value::as_str))
                .unwrap_or("Unknown error");
            error_message.set(msg.to_string());
        } else if done_flag {
            is_done.set(true);
            is_error.set(false);
            progress_pct.set(100);
            if !auto_close_armed.get() {
                auto_close_armed.set(true);
                set_timeout(Duration::from_millis(850), move || {
                    host_post("close", json!({ "ok": true }));
                });
            }
        }
    });

    let toggle_locale = move || locale.set(locale.get().toggled());

    let start_install = move || {
        let dir = install_dir.get().trim().to_string();
        if dir.is_empty() {
            return;
        }
        operation.set(OperationKind::Install);
        phase.set(ProgressPhaseKey::Preparing);
        progress_pct.set(6);
        is_done.set(false);
        is_error.set(false);
        error_message.set(String::new());
        mode.set(ViewMode::Progress);
        host_post(
            "startInstall",
            json!({
                "installDir": dir,
                "scope": scope.get().as_str(),
                "createDesktopShortcut": create_desktop.get(),
                "createStartMenuShortcut": create_start_menu.get(),
                "launchAfterInstall": launch_after.get(),
            }),
        );
    };

    let confirm_uninstall = move || {
        operation.set(OperationKind::Uninstall);
        phase.set(ProgressPhaseKey::Preparing);
        progress_pct.set(15);
        is_done.set(false);
        is_error.set(false);
        error_message.set(String::new());
        mode.set(ViewMode::Progress);
        host_post(
            "confirmUninstall",
            json!({
                "confirmed": true,
                "removeUserData": remove_user_data.get(),
            }),
        );
    };

    let handle_cancel = move || {
        host_post("cancel", json!({}));
    };

    let handle_lock_action = move |action: &'static str| {
        blocking_processes.set(Vec::new());
        host_post("lockAction", json!({ "action": action }));
    };

    let version_for_welcome = version.clone();
    let per_user_for_welcome = default_per_user.clone();
    let per_user_for_scope = default_per_user.clone();
    let per_machine_for_scope = default_per_machine.clone();

    view()
        .app_class(cls("flex-1 bg-background text-foreground"))
        .child(dynamic(move || match mode.get() {
            // 1. WELCOME / ONE-CLICK INSTALL
            ViewMode::Setup => {
                let ver_text = version_for_welcome.clone();
                let pu_hint = per_user_for_welcome.clone();
                view()
                    .app_class(cls("flex-1"))
                    .child(immersive_header_bar(
                        view(),
                        ui::button("")
                            .label(move || Some(SharedString::from(locale.get().copy().lang_toggle)))
                            .ghost()
                            .sm()
                            .icon(Some(IconName::Globe))
                            .on_press(toggle_locale),
                    ))
                    .child(
                        view()
                            .app_class(cls("flex-1 px-7 pb-5 justify-between"))
                            .child(
                                view()
                                    .app_class(cls("flex-1 items-center justify-center gap-6"))
                                    .child(
                                        view()
                                            .app_class(cls("items-center gap-3.5"))
                                            .child(cherry_brand_mark(BrandSize::Lg))
                                            .child(
                                                view()
                                                    .app_class(cls("items-center gap-1.5"))
                                                    .child(
                                                        text(move || {
                                                            SharedString::from(
                                                                locale.get().copy().welcome_title,
                                                            )
                                                        })
                                                        .app_class(cls(
                                                            "text-2xl font-bold tracking-tight text-foreground",
                                                        )),
                                                    )
                                                    .child(
                                                        text(move || {
                                                            SharedString::from(
                                                                locale.get().copy().welcome_subtitle,
                                                            )
                                                        })
                                                        .app_class(cls(
                                                            "text-sm text-muted-foreground",
                                                        )),
                                                    ),
                                            ),
                                    )
                                    .child(
                                        view()
                                            .app_class(cls("w-72 gap-2.5"))
                                            .child(
                                                ui::button("")
                                                    .label(move || {
                                                        Some(SharedString::from(
                                                            locale.get().copy().one_click_install,
                                                        ))
                                                    })
                                                    .lg()
                                                    .app_class(cls("w-full"))
                                                    .disabled(move || {
                                                        install_dir.get().trim().is_empty()
                                                    })
                                                    .on_press(start_install),
                                            )
                                            .child(
                                                ui::button("")
                                                    .label(move || {
                                                        Some(SharedString::from(
                                                            locale.get().copy().custom_install,
                                                        ))
                                                    })
                                                    .outline()
                                                    .lg()
                                                    .app_class(cls("w-full"))
                                                    .on_press(move || mode.set(ViewMode::Custom)),
                                            ),
                                    ),
                            )
                            .child(view().app_class(cls("items-center pb-1 max-w-full")).child(
                                text(move || {
                                    let c = locale.get().copy();
                                    let current_dir = install_dir.get();
                                    let hint = if !current_dir.is_empty()
                                        && !current_dir.eq_ignore_ascii_case(&pu_hint)
                                    {
                                        format!(
                                            "{}{}",
                                            c.existing_target_prefix,
                                            soft_wrap_paths(&current_dir)
                                        )
                                    } else {
                                        c.default_target_hint.to_string()
                                    };
                                    if ver_text.is_empty() {
                                        SharedString::from(hint)
                                    } else {
                                        SharedString::from(format!("v{ver_text} · {hint}"))
                                    }
                                })
                                .app_class(cls("text-xs text-muted-foreground text-center")),
                            )),
                    )
                    .into_element()
            }

            // 2. CUSTOM INSTALL ROUTE (Immersive top bar, flush-left back button, single-layer flat canvas)
            ViewMode::Custom => {
                let pu_dir = per_user_for_scope.clone();
                let pm_dir = per_machine_for_scope.clone();
                let select_per_user = move || {
                    scope.set(ScopeKind::PerUser);
                    if !custom_dir_edited.get() && !pu_dir.is_empty() {
                        install_dir.set(pu_dir.clone());
                    }
                };
                let select_per_machine = move || {
                    scope.set(ScopeKind::PerMachine);
                    if !custom_dir_edited.get() && !pm_dir.is_empty() {
                        install_dir.set(pm_dir.clone());
                    }
                };
                let browse_folder = move || {
                    let dialog_title = locale.get().copy().install_location.to_string();
                    let cur = install_dir.get();
                    spawn(async move {
                        let mut dialog = file_dialog().title(dialog_title);
                        if let Some(existing) = nearest_existing_dir(&cur) {
                            dialog = dialog.directory(existing);
                        }
                        if let Ok(Some(picked)) = dialog.open_folder().await {
                            let target = normalize_browsed_install_dir(&picked);
                            install_dir.set(target.to_string_lossy().into_owned());
                            custom_dir_edited.set(true);
                        }
                    });
                };

                view()
                    .app_class(cls("flex-1"))
                    .child(immersive_header_bar(
                        ui::button("")
                            .label(move || Some(SharedString::from(locale.get().copy().back)))
                            .ghost()
                            .sm()
                            .icon(Some(IconName::ChevronLeft))
                            .app_class(cls("-ml-1"))
                            .on_press(move || mode.set(ViewMode::Setup)),
                        ui::button("")
                            .label(move || Some(SharedString::from(locale.get().copy().lang_toggle)))
                            .ghost()
                            .sm()
                            .icon(Some(IconName::Globe))
                            .on_press(toggle_locale),
                    ))
                    .child(
                        view()
                            .app_class(cls("flex-1 px-7 pt-1 pb-5 justify-between gap-4"))
                            .child(
                                view()
                                    .app_class(cls("flex-1 gap-4"))
                                    .child(
                                        view()
                                            .app_class(cls("flex-row items-center gap-3"))
                                            .child(cherry_brand_mark(BrandSize::Sm))
                                            .child(
                                                text(move || {
                                                    SharedString::from(
                                                        locale.get().copy().custom_title,
                                                    )
                                                })
                                                .app_class(cls(
                                                    "text-lg font-bold tracking-tight text-foreground",
                                                )),
                                            ),
                                    )
                            // Install Location
                            .child(
                                view()
                                    .app_class(cls("gap-1.5"))
                                    .child(
                                        text(move || {
                                            SharedString::from(locale.get().copy().install_location)
                                        })
                                        .app_class(cls("text-xs font-medium text-muted-foreground")),
                                    )
                                    .child(
                                        view()
                                            .app_class(cls("flex-row items-center gap-2"))
                                            .child(
                                                view().app_class(cls("flex-1")).child(
                                                    ui::input()
                                                        .value(move || {
                                                            Some(SharedString::from(install_dir.get()))
                                                        })
                                                        .on_change(move |v: &SharedString| {
                                                            install_dir.set(v.to_string());
                                                            custom_dir_edited.set(true);
                                                        }),
                                                ),
                                            )
                                            .child(
                                                ui::button("")
                                                    .label(move || {
                                                        Some(SharedString::from(
                                                            locale.get().copy().browse,
                                                        ))
                                                    })
                                                    .outline()
                                                    .icon(Some(IconName::Folder))
                                                    .on_press(browse_folder),
                                            ),
                                    ),
                            )
                            // Install Scope
                            .child(
                                view()
                                    .app_class(cls("gap-1.5"))
                                    .child(
                                        text(move || {
                                            SharedString::from(locale.get().copy().install_scope)
                                        })
                                        .app_class(cls("text-xs font-medium text-muted-foreground")),
                                    )
                                    .child(
                                        view()
                                            .app_class(cls("flex-row gap-2"))
                                            .child(
                                                view().app_class(cls("flex-1")).child(
                                                    ui::button("")
                                                        .label(move || {
                                                            Some(SharedString::from(
                                                                locale.get().copy().scope_per_user,
                                                            ))
                                                        })
                                                        .variant(move || {
                                                            if scope.get() == ScopeKind::PerUser {
                                                                ButtonVariant::Default
                                                            } else {
                                                                ButtonVariant::Outline
                                                            }
                                                        })
                                                        .size(ButtonSize::Sm)
                                                        .icon(Some(IconName::User))
                                                        .app_class(cls("w-full justify-start"))
                                                        .on_press(select_per_user),
                                                ),
                                            )
                                            .child(
                                                view().app_class(cls("flex-1")).child(
                                                    ui::button("")
                                                        .label(move || {
                                                            Some(SharedString::from(
                                                                locale.get().copy().scope_per_machine,
                                                            ))
                                                        })
                                                        .variant(move || {
                                                            if scope.get() == ScopeKind::PerMachine {
                                                                ButtonVariant::Default
                                                            } else {
                                                                ButtonVariant::Outline
                                                            }
                                                        })
                                                        .size(ButtonSize::Sm)
                                                        .icon(Some(IconName::Lock))
                                                        .app_class(cls("w-full justify-start"))
                                                        .on_press(select_per_machine),
                                                ),
                                            ),
                                    )
                                    .child(dynamic(move || {
                                        (scope.get() == ScopeKind::PerMachine).then(|| {
                                            text(move || {
                                                SharedString::from(
                                                    locale.get().copy().scope_admin_hint,
                                                )
                                            })
                                            .app_class(cls("text-xs text-muted-foreground"))
                                        })
                                    })),
                            )
                            .child(ui::separator())
                            // Shortcuts & Launch
                            .child(
                                view()
                                    .app_class(cls("gap-2.5"))
                                    .child(
                                        text(move || {
                                            SharedString::from(locale.get().copy().options_label)
                                        })
                                        .app_class(cls("text-xs font-medium text-muted-foreground")),
                                    )
                                    .child(
                                        view()
                                            .app_class(cls("flex-row items-center gap-2.5"))
                                            .child(
                                                ui::checkbox()
                                                    .checked(move || Some(create_desktop.get()))
                                                    .accessibility_label(move || {
                                                        Some(SharedString::from(
                                                            locale
                                                                .get()
                                                                .copy()
                                                                .create_desktop_shortcut,
                                                        ))
                                                    })
                                                    .on_checked_change(move |on: &bool| {
                                                        create_desktop.set(*on)
                                                    }),
                                            )
                                            .child(
                                                text(move || {
                                                    SharedString::from(
                                                        locale.get().copy().create_desktop_shortcut,
                                                    )
                                                })
                                                .app_class(cls("text-sm text-foreground")),
                                            ),
                                    )
                                    .child(
                                        view()
                                            .app_class(cls("flex-row items-center gap-2.5"))
                                            .child(
                                                ui::checkbox()
                                                    .checked(move || Some(create_start_menu.get()))
                                                    .accessibility_label(move || {
                                                        Some(SharedString::from(
                                                            locale
                                                                .get()
                                                                .copy()
                                                                .create_start_menu_shortcut,
                                                        ))
                                                    })
                                                    .on_checked_change(move |on: &bool| {
                                                        create_start_menu.set(*on)
                                                    }),
                                            )
                                            .child(
                                                text(move || {
                                                    SharedString::from(
                                                        locale
                                                            .get()
                                                            .copy()
                                                            .create_start_menu_shortcut,
                                                    )
                                                })
                                                .app_class(cls("text-sm text-foreground")),
                                            ),
                                    )
                                    .child(
                                        view()
                                            .app_class(cls("flex-row items-center gap-2.5"))
                                            .child(
                                                ui::checkbox()
                                                    .checked(move || Some(launch_after.get()))
                                                    .accessibility_label(move || {
                                                        Some(SharedString::from(
                                                            locale
                                                                .get()
                                                                .copy()
                                                                .launch_after_install,
                                                        ))
                                                    })
                                                    .on_checked_change(move |on: &bool| {
                                                        launch_after.set(*on)
                                                    }),
                                            )
                                            .child(
                                                text(move || {
                                                    SharedString::from(
                                                        locale.get().copy().launch_after_install,
                                                    )
                                                })
                                                .app_class(cls("text-sm text-foreground")),
                                            ),
                                    ),
                            ),
                    )
                    .child(
                        view()
                            .app_class(cls("flex-row items-center justify-end gap-2.5 pt-1"))
                            .child(
                                ui::button("")
                                    .label(move || {
                                        Some(SharedString::from(locale.get().copy().cancel))
                                    })
                                    .outline()
                                    .on_press(handle_cancel),
                            )
                            .child(
                                ui::button("")
                                    .label(move || {
                                        Some(SharedString::from(locale.get().copy().start_install))
                                    })
                                    .icon(Some(IconName::Download))
                                    .disabled(move || install_dir.get().trim().is_empty())
                                    .on_press(start_install),
                            ),
                    ),
                    )
                    .into_element()
            }

            // 3. PROGRESS / COMPLETION / ERROR
            ViewMode::Progress => view()
                .app_class(cls("flex-1"))
                .child(immersive_header_bar(
                    view(),
                    ui::button("")
                        .label(move || Some(SharedString::from(locale.get().copy().lang_toggle)))
                        .ghost()
                        .sm()
                        .icon(Some(IconName::Globe))
                        .on_press(toggle_locale),
                ))
                .child(
                    view()
                        .app_class(cls("flex-1 px-8 pb-5 justify-between gap-4"))
                        .child(
                            view()
                                .app_class(cls("flex-1 items-center justify-center gap-4"))
                                .child(cherry_brand_mark(BrandSize::Lg))
                                .child(
                                    view()
                                        .app_class(cls("items-center gap-1.5"))
                                        .child(
                                            text(move || {
                                                let loc = locale.get();
                                                let op = operation.get();
                                                let c = loc.copy();
                                                let title = if is_error.get() {
                                                    c.progress_fail_title(loc, op)
                                                } else if is_done.get() {
                                                    c.progress_done_title(loc, op)
                                                } else {
                                                    c.progress_title(loc, op)
                                                };
                                                SharedString::from(title)
                                            })
                                            .app_class(cls(
                                                "text-xl font-bold tracking-tight text-foreground",
                                            )),
                                        )
                                        .child(dynamic(move || {
                                            (!is_error.get()).then(|| {
                                                view()
                                                    .app_class(cls("flex-row items-center gap-2"))
                                                    .child(dynamic(move || {
                                                        (!is_done.get()).then(|| {
                                                            ui::spinner().app_class(cls(
                                                                "size-3.5 text-[#EA5E5D]",
                                                            ))
                                                        })
                                                    }))
                                                    .child(
                                                        text(move || {
                                                            let loc = locale.get();
                                                            let op = operation.get();
                                                            let c = loc.copy();
                                                            if is_done.get() {
                                                                SharedString::from(
                                                                    c.done_subtext(loc, op),
                                                                )
                                                            } else {
                                                                SharedString::from(format!(
                                                                    "{} {}%",
                                                                    c.phase_label(loc, phase.get()),
                                                                    progress_pct.get()
                                                                ))
                                                            }
                                                        })
                                                        .app_class(cls(
                                                            "text-sm text-muted-foreground",
                                                        )),
                                                    )
                                            })
                                        })),
                                )
                                .child(
                                    view()
                                        .app_class(cls("w-full max-w-[380px] gap-3"))
                                        .child(cherry_progress_bar(progress_pct, is_error))
                                        .child(dynamic(move || {
                                            is_error.get().then(|| {
                                                destructive_callout::<_, _, View>(
                                                    IconName::CircleAlert,
                                                    move || {
                                                        let loc = locale.get();
                                                        SharedString::from(
                                                            loc.copy().progress_fail_title(
                                                                loc,
                                                                operation.get(),
                                                            ),
                                                        )
                                                    },
                                                    move || {
                                                        SharedString::from(soft_wrap_paths(
                                                            &error_message.get(),
                                                        ))
                                                    },
                                                    None,
                                                )
                                            })
                                        }))
                                        .child(dynamic(move || {
                                            let procs = blocking_processes.get();
                                            (!procs.is_empty()).then(move || {
                                                let loc = locale.get();
                                                let mut lines: Vec<String> = procs
                                                    .iter()
                                                    .take(3)
                                                    .map(|p| {
                                                        format!("• {} (PID {})", p.name, p.pid)
                                                    })
                                                    .collect();
                                                if procs.len() > 3 {
                                                    let more = procs.len() - 3;
                                                    lines.push(match loc {
                                                        Locale::Zh => {
                                                            format!("… 等另外 {more} 个进程")
                                                        }
                                                        Locale::En => {
                                                            format!("… and {more} more")
                                                        }
                                                    });
                                                }
                                                let list = lines.join("\n");
                                                destructive_callout(
                                                    IconName::TriangleAlert,
                                                    move || {
                                                        SharedString::from(
                                                            locale.get().copy().blocking_title,
                                                        )
                                                    },
                                                    move || {
                                                        SharedString::from(format!(
                                                            "{}\n{}",
                                                            locale.get().copy().blocking_desc,
                                                            list
                                                        ))
                                                    },
                                                    Some(
                                                        view()
                                                            .app_class(cls(
                                                                "flex-row items-center gap-2 pt-2",
                                                            ))
                                                            .child(
                                                                ui::button("")
                                                                    .label(move || {
                                                                        Some(SharedString::from(
                                                                            locale
                                                                                .get()
                                                                                .copy()
                                                                                .retry,
                                                                        ))
                                                                    })
                                                                    .outline()
                                                                    .sm()
                                                                    .icon(Some(IconName::RefreshCw))
                                                                    .on_press(move || {
                                                                        handle_lock_action("retry")
                                                                    }),
                                                            )
                                                            .child(
                                                                ui::button("")
                                                                    .label(move || {
                                                                        Some(SharedString::from(
                                                                            locale
                                                                                .get()
                                                                                .copy()
                                                                                .force_close,
                                                                        ))
                                                                    })
                                                                    .destructive()
                                                                    .sm()
                                                                    .on_press(move || {
                                                                        handle_lock_action(
                                                                            "force_close",
                                                                        )
                                                                    }),
                                                            )
                                                            .child(
                                                                ui::button("")
                                                                    .label(move || {
                                                                        Some(SharedString::from(
                                                                            locale
                                                                                .get()
                                                                                .copy()
                                                                                .cancel,
                                                                        ))
                                                                    })
                                                                    .ghost()
                                                                    .sm()
                                                                    .on_press(move || {
                                                                        handle_lock_action("cancel")
                                                                    }),
                                                            ),
                                                    ),
                                                )
                                            })
                                        })),
                                ),
                        )
                        .child(
                            view()
                                .app_class(cls("flex-row items-center justify-center shrink-0 min-h-9 pt-1"))
                                .child(dynamic(move || {
                                    if is_done.get() {
                                        Some(
                                            ui::button("")
                                                .label(move || {
                                                    Some(SharedString::from(
                                                        locale.get().copy().done,
                                                    ))
                                                })
                                                .outline()
                                                .sm()
                                                .icon(Some(IconName::Check))
                                                .on_press(move || {
                                                    host_post("close", json!({ "ok": true }));
                                                })
                                                .into_element(),
                                        )
                                    } else if is_error.get() {
                                        Some(
                                            ui::button("")
                                                .label(move || {
                                                    Some(SharedString::from(
                                                        locale.get().copy().close,
                                                    ))
                                                })
                                                .outline()
                                                .icon(Some(IconName::X))
                                                .on_press(move || {
                                                    host_post("close", json!({ "ok": false }));
                                                })
                                                .into_element(),
                                        )
                                    } else {
                                        None
                                    }
                                })),
                        ),
                )
                .into_element(),

            // 4. UNINSTALL CONFIRMATION
            ViewMode::Uninstall => view()
                .app_class(cls("flex-1"))
                .child(immersive_header_bar(
                    view(),
                    ui::button("")
                        .label(move || Some(SharedString::from(locale.get().copy().lang_toggle)))
                        .ghost()
                        .sm()
                        .icon(Some(IconName::Globe))
                        .on_press(toggle_locale),
                ))
                .child(
                    view()
                        .app_class(cls("flex-1 px-7 pt-1 pb-5 justify-between gap-4"))
                        .child(
                            view()
                                .app_class(cls("flex-row items-center gap-3"))
                                .child(cherry_brand_mark(BrandSize::Md))
                                .child(
                                    view()
                                        .app_class(cls("gap-0.5"))
                                        .child(
                                            text(move || {
                                                SharedString::from(
                                                    locale.get().copy().uninstall_title,
                                                )
                                            })
                                            .app_class(cls(
                                                "text-lg font-bold tracking-tight text-foreground",
                                            )),
                                        )
                                        .child(
                                            text(move || {
                                                SharedString::from(
                                                    locale.get().copy().uninstall_subtitle,
                                                )
                                            })
                                            .app_class(cls("text-xs text-muted-foreground")),
                                        ),
                                ),
                        )
                .child(
                    view()
                        .app_class(cls("flex-1 gap-4 justify-center"))
                        .child(
                            view()
                                .app_class(cls("gap-1.5"))
                                .child(
                                    text(move || {
                                        SharedString::from(
                                            locale.get().copy().uninstall_location_label,
                                        )
                                    })
                                    .app_class(cls("text-xs font-medium text-muted-foreground")),
                                )
                                .child(
                                    view().app_class(cls("px-3 py-2 rounded-md bg-muted")).child(
                                        text(move || SharedString::from(install_dir.get()))
                                            .app_class(cls("text-xs text-muted-foreground")),
                                    ),
                                ),
                        )
                        .child(ui::separator())
                        .child(
                            view()
                                .app_class(cls("gap-2.5"))
                                .child(
                                    view()
                                        .app_class(cls("flex-row items-center gap-2.5"))
                                        .child(
                                            ui::checkbox()
                                                .checked(move || Some(remove_user_data.get()))
                                                .accessibility_label(move || {
                                                    Some(SharedString::from(
                                                        locale.get().copy().remove_user_data_label,
                                                    ))
                                                })
                                                .on_checked_change(move |on: &bool| {
                                                    remove_user_data.set(*on)
                                                }),
                                        )
                                        .child(
                                            text(move || {
                                                SharedString::from(
                                                    locale.get().copy().remove_user_data_label,
                                                )
                                            })
                                            .app_class(cls("text-sm font-medium text-foreground")),
                                        ),
                                )
                                .child(dynamic(move || {
                                    if !remove_user_data.get() {
                                        text(move || {
                                            SharedString::from(
                                                locale.get().copy().keep_user_data_desc,
                                            )
                                        })
                                        .app_class(cls(
                                            "text-xs text-muted-foreground pl-7 leading-relaxed",
                                        ))
                                        .into_element()
                                    } else {
                                        destructive_callout::<_, _, View>(
                                            IconName::TriangleAlert,
                                            move || {
                                                SharedString::from(
                                                    locale
                                                        .get()
                                                        .copy()
                                                        .remove_user_data_warning_title,
                                                )
                                            },
                                            move || {
                                                SharedString::from(
                                                    locale
                                                        .get()
                                                        .copy()
                                                        .remove_user_data_warning_desc,
                                                )
                                            },
                                            None,
                                        )
                                        .into_element()
                                    }
                                })),
                        ),
                )
                .child(
                    view()
                        .app_class(cls("flex-row items-center justify-end gap-2.5 pt-1"))
                        .child(
                            ui::button("")
                                .label(move || {
                                    Some(SharedString::from(locale.get().copy().cancel))
                                })
                                .outline()
                                .on_press(handle_cancel),
                        )
                            .child(
                                ui::button("")
                                    .label(move || {
                                        Some(SharedString::from(
                                            locale.get().copy().confirm_uninstall,
                                        ))
                                    })
                                    .destructive()
                                    .icon(Some(IconName::Trash2))
                                    .on_press(confirm_uninstall),
                            ),
                    ),
                )
                .into_element(),
        }))
}
