use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use installer_core::APP_ID;
use installer_core::error::{InstallerError, Result};
use installer_core::state::InstallScope;
use installer_core::ui_contract::{
    BlockingProcess, HeadlessUiHost, InstallChoice, InstallDefaults, LockAction, ProgressEvent,
    ProgressPhase, UiHost, UninstallChoice,
};
use installer_core::win_shell::default_install_dir;
use nsh_engine::{Bundle, HostChannel};
use serde::Serialize;
use serde_json::{Map, Value, json};

#[cfg(target_os = "linux")]
use nsh_platform_linux as platform;
#[cfg(target_os = "macos")]
use nsh_platform_macos as platform;
#[cfg(target_os = "windows")]
use nsh_platform_windows as platform;

const UI_BUNDLE_JS: &str = include_str!(concat!(env!("OUT_DIR"), "/bundle.js"));
const UI_MAIN_WINDOW_JSON: &str = r#"{"defaultPosition":"center","resizable":false}"#;
const UI_CAPABILITIES_JSON: &str =
    r#"{"host":["startInstall","confirmUninstall","browseDir","lockAction","cancel","close"],"windows":true,"picker":{"files":true}}"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OperationKind {
    Install,
    Update,
    Migrate,
    Uninstall,
}

impl OperationKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Install => "install",
            Self::Update => "update",
            Self::Migrate => "migrate",
            Self::Uninstall => "uninstall",
        }
    }

    fn from_title(title: &str) -> Self {
        let lower = title.to_ascii_lowercase();
        if lower.contains("uninstall") || title.contains("卸载") {
            Self::Uninstall
        } else if lower.contains("migrat") || title.contains("升级") {
            Self::Migrate
        } else if lower.contains("install") || title.contains("安装") {
            Self::Install
        } else {
            Self::Update
        }
    }

    fn window_title(self, locale: &str) -> &'static str {
        match (self, locale) {
            (Self::Install, "zh") => "正在安装 Cherry Studio",
            (Self::Update, "zh") => "正在更新 Cherry Studio",
            (Self::Migrate, "zh") => "正在升级 Cherry Studio",
            (Self::Uninstall, "zh") => "正在卸载 Cherry Studio",
            (Self::Install, _) => "Installing Cherry Studio",
            (Self::Update, _) => "Updating Cherry Studio",
            (Self::Migrate, _) => "Upgrading Cherry Studio",
            (Self::Uninstall, _) => "Uninstalling Cherry Studio",
        }
    }
}

fn phase_key(phase: ProgressPhase) -> &'static str {
    match phase {
        ProgressPhase::Preparing => "preparing",
        ProgressPhase::Downloading => "downloading",
        ProgressPhase::Verifying => "verifying",
        ProgressPhase::Staging => "staging",
        ProgressPhase::WaitingForExit => "waitingForExit",
        ProgressPhase::Activating => "activating",
        ProgressPhase::RegisteringShell => "registeringShell",
        ProgressPhase::Completed => "completed",
        ProgressPhase::Failed => "failed",
    }
}

/// Detect whether the host OS locale prefers Simplified Chinese or English.
pub fn detect_locale_code() -> &'static str {
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = std::env::var(key)
            && !val.trim().is_empty()
        {
            return locale_for_tag(&val);
        }
    }
    #[cfg(windows)]
    {
        if let Some(tag) = windows_user_locale_name() {
            return locale_for_tag(&tag);
        }
    }
    "en"
}

pub fn locale_for_tag(tag: &str) -> &'static str {
    let lower = tag.to_ascii_lowercase();
    if lower.starts_with("zh") { "zh" } else { "en" }
}

#[cfg(windows)]
fn windows_user_locale_name() -> Option<String> {
    unsafe extern "system" {
        fn GetUserDefaultLocaleName(lp_locale_name: *mut u16, cch_locale_name: i32) -> i32;
    }
    let mut buf = [0u16; 85];
    let len = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
    if len > 1 {
        Some(String::from_utf16_lossy(&buf[..(len as usize - 1)]))
    } else {
        None
    }
}

#[derive(Debug, Clone, Default)]
pub struct UiSnapshot {
    pub subtitle: String,
    pub detail: Option<String>,
    pub progress_fraction: f32,
    pub is_done: bool,
    pub is_error: bool,
}

#[derive(Default)]
struct SharedBridgeState {
    window_active: bool,
    outcome_ok: bool,
    lock_action: Option<LockAction>,
    snapshot: UiSnapshot,
}

fn global_snapshot_store() -> &'static Arc<Mutex<UiSnapshot>> {
    static STORE: OnceLock<Arc<Mutex<UiSnapshot>>> = OnceLock::new();
    STORE.get_or_init(|| Arc::new(Mutex::new(UiSnapshot::default())))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsBlockingProcess<'a> {
    pid: u32,
    name: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsProgressPayload<'a> {
    phase: &'static str,
    fraction: Option<f32>,
    message: &'a str,
    detail: Option<&'a str>,
    is_done: bool,
    is_error: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    blocking_processes: Option<Vec<JsBlockingProcess<'a>>>,
}

/// Build the trusted embedded `nsh` TSX bundle with centered, non-resizable window defaults.
pub fn build_ui_bundle() -> Bundle {
    let mut bundle = Bundle::source(UI_BUNDLE_JS.to_owned())
        .with_capabilities_json(Some(UI_CAPABILITIES_JSON))
        .expect("installer-ui capabilities JSON must be valid")
        .with_main_window(Some(UI_MAIN_WINDOW_JSON));
    bundle.app_id = Some(APP_ID.to_owned());
    bundle
}

fn ensure_ui_sets_registered() {
    static REGISTERED: OnceLock<()> = OnceLock::new();
    REGISTERED.get_or_init(|| {
        platform::set_ui_sets(vec![nsh_base::registry(), nsh_shadcn::registry()]);
    });
}

fn send_progress_event(channel: &HostChannel, event: &ProgressEvent) {
    let is_done = event.phase == ProgressPhase::Completed;
    let is_error = event.phase == ProgressPhase::Failed;
    let payload = JsProgressPayload {
        phase: phase_key(event.phase),
        fraction: if is_error { None } else { event.fraction },
        message: &event.message,
        detail: event.detail.as_deref(),
        is_done,
        is_error,
        blocking_processes: None,
    };
    if let Ok(val) = serde_json::to_value(payload) {
        let _ = channel.send("progress", val);
    }
}

fn publish_worker_result(
    res: Result<()>,
    host: &NshUiHost,
    bridge: &Arc<(Mutex<SharedBridgeState>, Condvar)>,
) {
    match res {
        Ok(()) => {
            if let Ok(mut g) = bridge.0.lock() {
                g.outcome_ok = true;
            }
            host.on_progress(ProgressEvent {
                phase: ProgressPhase::Completed,
                fraction: Some(1.0),
                message: "Completed".to_string(),
                detail: None,
                transferred_bytes: None,
                total_bytes: None,
            });
        }
        Err(err) => {
            if let Ok(mut g) = bridge.0.lock() {
                g.outcome_ok = false;
            }
            host.on_progress(ProgressEvent {
                phase: ProgressPhase::Failed,
                fraction: None,
                message: err.to_string(),
                detail: None,
                transferred_bytes: None,
                total_bytes: None,
            });
        }
    }
}

#[cfg(windows)]
fn post_wm_close_to_process_windows() {
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM, WPARAM};
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowThreadProcessId, PostMessageW, WM_CLOSE,
    };

    unsafe extern "system" fn enum_cb(hwnd: HWND, target_pid: LPARAM) -> BOOL {
        let mut pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == target_pid.0 as u32 {
                let _ = PostMessageW(hwnd, WM_CLOSE, WPARAM(0), LPARAM(0));
            }
        }
        BOOL(1)
    }

    unsafe {
        let pid = GetCurrentProcessId();
        let _ = EnumWindows(Some(enum_cb), LPARAM(pid as isize));
    }
}

/// Request a clean native window teardown from the Rust host side when the TSX frontend cannot
/// rely on `currentWindow()?.close()` (notably Windows `nsh` where `run_app` owns process exit).
fn close_live_window(exit_code: i32) {
    #[cfg(windows)]
    post_wm_close_to_process_windows();

    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(250));
        std::process::exit(exit_code);
    });
}

fn install_common_handlers(
    channel: &HostChannel,
    bridge: Arc<(Mutex<SharedBridgeState>, Condvar)>,
) {
    let cancel_bridge = Arc::clone(&bridge);
    channel.handle("cancel", move |call| {
        let live = if let Ok(mut g) = cancel_bridge.0.lock() {
            g.outcome_ok = false;
            g.lock_action = Some(LockAction::Cancel);
            cancel_bridge.1.notify_all();
            g.window_active
        } else {
            false
        };
        call.resolve(json!({ "ok": true }));
        if live {
            close_live_window(1);
        }
    });

    let close_bridge = Arc::clone(&bridge);
    channel.handle("close", move |call| {
        let requested_ok = call.data().get("ok").and_then(Value::as_bool);
        let (live, outcome_ok) = if let Ok(g) = close_bridge.0.lock() {
            (g.window_active, requested_ok.unwrap_or(g.outcome_ok))
        } else {
            (false, requested_ok.unwrap_or(true))
        };
        call.resolve(json!({ "ok": true }));
        if live {
            close_live_window(if outcome_ok { 0 } else { 1 });
        }
    });

    let lock_bridge = Arc::clone(&bridge);
    channel.handle("lockAction", move |call| {
        let action = match call.data().get("action").and_then(Value::as_str) {
            Some("force_close") => LockAction::ForceClose,
            Some("retry") => LockAction::Retry,
            _ => LockAction::Cancel,
        };
        if let Ok(mut g) = lock_bridge.0.lock() {
            g.lock_action = Some(action);
            lock_bridge.1.notify_all();
        }
        call.resolve(json!({ "ok": true }));
    });
}

fn run_nsh_window(
    title: &str,
    size: (i32, i32),
    channel: HostChannel,
    bridge: &Arc<(Mutex<SharedBridgeState>, Condvar)>,
) -> bool {
    ensure_ui_sets_registered();
    if let Ok(mut g) = bridge.0.lock() {
        g.window_active = true;
    }

    let _ = platform::run_app(
        platform::AppSource::Bundle(build_ui_bundle()),
        platform::AppOptions {
            title: title.to_owned(),
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            app_id: APP_ID.to_owned(),
            size,
            host: channel,
            ..Default::default()
        },
    );

    if let Ok(mut g) = bridge.0.lock() {
        g.window_active = false;
        if g.lock_action.is_none() {
            g.lock_action = Some(LockAction::Cancel);
            bridge.1.notify_all();
        }
        return g.outcome_ok;
    }
    true
}

/// Run the Cherry-branded Setup Wizard and execute `on_confirm` inside the same `nsh` session so
/// Windows process teardown occurs only after installation finishes.
pub fn run_setup_wizard_and_install<F>(
    defaults: InstallDefaults,
    headless: bool,
    on_confirm: F,
) -> Result<()>
where
    F: FnOnce(InstallChoice, &NshUiHost) -> Result<()> + Send + 'static,
{
    run_setup_wizard_with_version(defaults, None, headless, on_confirm)
}

pub fn run_setup_wizard_with_version<F>(
    defaults: InstallDefaults,
    version: Option<String>,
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

    let locale = detect_locale_code();
    let title = if locale == "zh" {
        "安装 Cherry Studio"
    } else {
        "Install Cherry Studio"
    };
    let channel = HostChannel::new();
    let mut params = Map::new();
    params.insert("mode".into(), json!("setup"));
    params.insert("operation".into(), json!("install"));
    params.insert("locale".into(), json!(locale));
    if let Some(ref v) = version {
        params.insert("version".into(), json!(v));
    }
    params.insert(
        "installDir".into(),
        json!(defaults.install_dir.to_string_lossy()),
    );
    params.insert(
        "defaultPerUserDir".into(),
        json!(default_install_dir(InstallScope::PerUser).to_string_lossy()),
    );
    params.insert(
        "defaultPerMachineDir".into(),
        json!(default_install_dir(InstallScope::PerMachine).to_string_lossy()),
    );
    params.insert(
        "scope".into(),
        json!(match defaults.scope {
            InstallScope::PerUser => "per_user",
            InstallScope::PerMachine => "per_machine",
        }),
    );
    params.insert(
        "createDesktopShortcut".into(),
        json!(defaults.create_desktop_shortcut),
    );
    params.insert(
        "createStartMenuShortcut".into(),
        json!(defaults.create_start_menu_shortcut),
    );
    params.insert(
        "launchAfterInstall".into(),
        json!(defaults.launch_after_install),
    );
    channel.set_params(params);

    let bridge = Arc::new((Mutex::new(SharedBridgeState::default()), Condvar::new()));
    install_common_handlers(&channel, Arc::clone(&bridge));

    let worker_slot: Arc<Mutex<Option<F>>> = Arc::new(Mutex::new(Some(on_confirm)));
    let install_channel = channel.clone();
    let install_bridge = Arc::clone(&bridge);
    channel.handle("startInstall", move |call| {
        let data = call.data().clone();
        call.resolve(json!({ "started": true }));
        let Some(run_fn) = worker_slot.lock().ok().and_then(|mut s| s.take()) else {
            return;
        };
        let choice = InstallChoice {
            install_dir: PathBuf::from(
                data.get("installDir")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            ),
            scope: match data.get("scope").and_then(Value::as_str) {
                Some("per_machine") => InstallScope::PerMachine,
                _ => InstallScope::PerUser,
            },
            create_desktop_shortcut: data
                .get("createDesktopShortcut")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            create_start_menu_shortcut: data
                .get("createStartMenuShortcut")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            launch_after_install: data
                .get("launchAfterInstall")
                .and_then(Value::as_bool)
                .unwrap_or(true),
        };
        let ch = install_channel.clone();
        let br = Arc::clone(&install_bridge);
        std::thread::spawn(move || {
            let host = NshUiHost::with_channel(ch, Arc::clone(&br));
            let res = run_fn(choice, &host);
            publish_worker_result(res, &host, &br);
        });
    });

    let ok = run_nsh_window(title, (520, 460), channel, &bridge);
    if ok {
        Ok(())
    } else {
        Err(InstallerError::Cancelled)
    }
}

/// Run the Cherry-branded Uninstall confirmation dialog and execute `on_confirm` inside the same
/// `nsh` session.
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

    let locale = detect_locale_code();
    let title = if locale == "zh" {
        "卸载 Cherry Studio"
    } else {
        "Uninstall Cherry Studio"
    };
    let channel = HostChannel::new();
    let mut params = Map::new();
    params.insert("mode".into(), json!("uninstall"));
    params.insert("operation".into(), json!("uninstall"));
    params.insert("locale".into(), json!(locale));
    params.insert("installDir".into(), json!(install_dir.to_string_lossy()));
    channel.set_params(params);

    let bridge = Arc::new((Mutex::new(SharedBridgeState::default()), Condvar::new()));
    install_common_handlers(&channel, Arc::clone(&bridge));

    let worker_slot: Arc<Mutex<Option<F>>> = Arc::new(Mutex::new(Some(on_confirm)));
    let uninstall_channel = channel.clone();
    let uninstall_bridge = Arc::clone(&bridge);
    channel.handle("confirmUninstall", move |call| {
        let data = call.data().clone();
        call.resolve(json!({ "started": true }));
        let Some(run_fn) = worker_slot.lock().ok().and_then(|mut s| s.take()) else {
            return;
        };
        let choice = UninstallChoice {
            confirmed: data
                .get("confirmed")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            remove_user_data: data
                .get("removeUserData")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        };
        let ch = uninstall_channel.clone();
        let br = Arc::clone(&uninstall_bridge);
        std::thread::spawn(move || {
            let host = NshUiHost::with_channel(ch, Arc::clone(&br));
            let res = run_fn(choice, &host);
            publish_worker_result(res, &host, &br);
        });
    });

    let ok = run_nsh_window(title, (500, 360), channel, &bridge);
    if ok {
        Ok(())
    } else {
        Err(InstallerError::Cancelled)
    }
}

/// Run a fallible update or migration workflow on a worker thread while streaming live progress
/// into the Cherry-branded `nsh` progress window (or inline when `headless` is true).
pub fn run_with_progress_window<T, F>(title: &str, headless: bool, work: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce(&NshUiHost) -> Result<T> + Send + 'static,
{
    run_with_operation_progress(OperationKind::from_title(title), None, headless, work)
}

pub fn run_with_operation_progress<T, F>(
    operation: OperationKind,
    version: Option<String>,
    headless: bool,
    work: F,
) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce(&NshUiHost) -> Result<T> + Send + 'static,
{
    if headless {
        let host = NshUiHost::new(true);
        return work(&host);
    }

    let locale = detect_locale_code();
    let window_title = operation.window_title(locale);
    let channel = HostChannel::new();
    let mut params = Map::new();
    params.insert("mode".into(), json!("progress"));
    params.insert("operation".into(), json!(operation.as_str()));
    params.insert("locale".into(), json!(locale));
    if let Some(ref v) = version {
        params.insert("version".into(), json!(v));
    }
    channel.set_params(params);

    let bridge = Arc::new((Mutex::new(SharedBridgeState::default()), Condvar::new()));
    if let Ok(mut g) = bridge.0.lock() {
        g.window_active = true;
    }
    install_common_handlers(&channel, Arc::clone(&bridge));

    let result_slot: Arc<Mutex<Option<Result<T>>>> = Arc::new(Mutex::new(None));
    let worker_slot = Arc::clone(&result_slot);
    let worker_channel = channel.clone();
    let worker_bridge = Arc::clone(&bridge);

    // HostChannel buffers events sent before JS subscribes, so fast completions/errors are never lost.
    let handle = std::thread::spawn(move || {
        let host = NshUiHost::with_channel(worker_channel, Arc::clone(&worker_bridge));
        let outcome = work(&host);
        match outcome {
            Ok(_) => {
                if let Ok(mut g) = worker_bridge.0.lock() {
                    g.outcome_ok = true;
                }
                host.on_progress(ProgressEvent {
                    phase: ProgressPhase::Completed,
                    fraction: Some(1.0),
                    message: "Completed".to_string(),
                    detail: None,
                    transferred_bytes: None,
                    total_bytes: None,
                });
            }
            Err(ref err) => {
                if let Ok(mut g) = worker_bridge.0.lock() {
                    g.outcome_ok = false;
                }
                host.on_progress(ProgressEvent {
                    phase: ProgressPhase::Failed,
                    fraction: None,
                    message: err.to_string(),
                    detail: None,
                    transferred_bytes: None,
                    total_bytes: None,
                });
            }
        }
        if let Ok(mut slot) = worker_slot.lock() {
            *slot = Some(outcome);
        }
    });

    run_nsh_window(window_title, (480, 330), channel, &bridge);
    let _ = handle.join();

    result_slot
        .lock()
        .ok()
        .and_then(|mut s| s.take())
        .unwrap_or(Err(InstallerError::Cancelled))
}

/// `UiHost` backed by the `longbridge/nsh` + `nsh-shadcn` TSX UI over `HostChannel`,
/// with automatic headless fallback when running silently (`--silent` / `--stage` / CI).
pub struct NshUiHost {
    headless: bool,
    channel: Option<HostChannel>,
    bridge: Option<Arc<(Mutex<SharedBridgeState>, Condvar)>>,
    fallback: HeadlessUiHost,
}

impl NshUiHost {
    pub fn new(headless: bool) -> Self {
        Self {
            headless,
            channel: None,
            bridge: None,
            fallback: HeadlessUiHost::default(),
        }
    }

    fn with_channel(
        channel: HostChannel,
        bridge: Arc<(Mutex<SharedBridgeState>, Condvar)>,
    ) -> Self {
        Self {
            headless: false,
            channel: Some(channel),
            bridge: Some(bridge),
            fallback: HeadlessUiHost::default(),
        }
    }
}

impl UiHost for NshUiHost {
    fn on_progress(&self, event: ProgressEvent) {
        let is_done = event.phase == ProgressPhase::Completed;
        let is_error = event.phase == ProgressPhase::Failed;
        let update_snap = |snap: &mut UiSnapshot| {
            snap.subtitle = event.message.clone();
            snap.detail = event.detail.clone();
            if !is_error
                && let Some(frac) = event.fraction
            {
                snap.progress_fraction = frac.clamp(0.0, 1.0);
            }
            snap.is_done = is_done;
            snap.is_error = is_error;
        };

        if let Ok(mut snap) = global_snapshot_store().lock() {
            update_snap(&mut snap);
        }
        if let Some(ref br) = self.bridge
            && let Ok(mut g) = br.0.lock()
        {
            update_snap(&mut g.snapshot);
        }
        if let Some(ref ch) = self.channel {
            send_progress_event(ch, &event);
        }
        self.fallback.on_progress(event);
    }

    fn prompt_install_options(&self, defaults: &InstallDefaults) -> Result<InstallChoice> {
        self.fallback.prompt_install_options(defaults)
    }

    fn prompt_blocking_processes(&self, processes: &[BlockingProcess]) -> Result<LockAction> {
        if self.headless {
            return self.fallback.prompt_blocking_processes(processes);
        }
        let (Some(ch), Some(br)) = (&self.channel, &self.bridge) else {
            return self.fallback.prompt_blocking_processes(processes);
        };

        let mut guard = br.0.lock().map_err(|_| InstallerError::Cancelled)?;
        if !guard.window_active {
            return self.fallback.prompt_blocking_processes(processes);
        }
        guard.lock_action = None;

        let payload = JsProgressPayload {
            phase: "waitingForExit",
            fraction: None,
            message: "Waiting for blocking processes",
            detail: None,
            is_done: false,
            is_error: false,
            blocking_processes: Some(
                processes
                    .iter()
                    .map(|p| JsBlockingProcess {
                        pid: p.pid,
                        name: &p.name,
                    })
                    .collect(),
            ),
        };
        if let Ok(val) = serde_json::to_value(payload) {
            let _ = ch.send("progress", val);
        }

        while guard.lock_action.is_none() && guard.window_active {
            guard = br.1.wait(guard).map_err(|_| InstallerError::Cancelled)?;
        }
        Ok(guard.lock_action.take().unwrap_or(LockAction::Cancel))
    }

    fn prompt_uninstall(&self, install_dir: &PathBuf) -> Result<UninstallChoice> {
        self.fallback.prompt_uninstall(install_dir)
    }

    fn show_error(&self, title: &str, message: &str) {
        self.on_progress(ProgressEvent {
            phase: ProgressPhase::Failed,
            fraction: None,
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
    use nsh_engine::EngineConfig;
    use nsh_testing::Headless;

    use super::*;

    fn start_headless_ui(params: Map<String, Value>) -> (Headless, HostChannel) {
        let channel = HostChannel::new();
        channel.set_params(params);
        let mut config = EngineConfig::new(build_ui_bundle());
        config.ui_sets = vec![nsh_base::registry(), nsh_shadcn::registry()];
        config.host = channel.clone();
        let app = Headless::start(config).expect("headless nsh TSX app must start cleanly");
        (app, channel)
    }

    #[test]
    fn headless_nsh_ui_host_updates_shared_progress_snapshot_without_filling_error() {
        let host = NshUiHost::new(true);
        host.on_progress(ProgressEvent {
            phase: ProgressPhase::Downloading,
            fraction: Some(0.45),
            message: "Downloading 2.3.1".to_string(),
            detail: Some("4.2 / 8.4 MB".to_string()),
            transferred_bytes: Some(4_200_000),
            total_bytes: Some(8_400_000),
        });
        {
            let snap = global_snapshot_store().lock().unwrap().clone();
            assert_eq!(snap.subtitle, "Downloading 2.3.1");
            assert!((snap.progress_fraction - 0.45).abs() < 0.01);
            assert!(!snap.is_error);
        }

        host.show_error("Update Failed", "Signature invalid");
        let snap = global_snapshot_store().lock().unwrap().clone();
        assert!(snap.is_error);
        assert!(
            (snap.progress_fraction - 0.45).abs() < 0.01,
            "error must NOT jump progress bar to 100%"
        );
    }

    #[test]
    fn selects_chinese_and_english_locale_codes() {
        assert_eq!(locale_for_tag("zh-CN"), "zh");
        assert_eq!(locale_for_tag("zh_Hans"), "zh");
        assert_eq!(locale_for_tag("en-US"), "en");
    }

    #[test]
    fn setup_wizard_tsx_supports_one_click_custom_route_and_host_close() {
        let mut params = Map::new();
        params.insert("mode".into(), json!("setup"));
        params.insert("operation".into(), json!("install"));
        params.insert("locale".into(), json!("zh"));
        params.insert("version".into(), json!("2.3.0"));
        params.insert("installDir".into(), json!(r"C:\Users\Alice\AppData\Local\Programs\Cherry Studio"));
        params.insert("defaultPerUserDir".into(), json!(r"C:\Users\Alice\AppData\Local\Programs\Cherry Studio"));
        params.insert("defaultPerMachineDir".into(), json!(r"C:\Program Files\Cherry Studio"));

        let (mut app, channel) = start_headless_ui(params);
        let started_payload: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
        let start_slot = Arc::clone(&started_payload);
        channel.handle("startInstall", move |call| {
            *start_slot.lock().unwrap() = Some(call.data().clone());
            call.resolve(json!({ "started": true }));
        });
        let closed_payload: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
        let close_slot = Arc::clone(&closed_payload);
        channel.handle("close", move |call| {
            *close_slot.lock().unwrap() = Some(call.data().clone());
            call.resolve(json!({ "ok": true }));
        });

        // Default landing page is clean One-Click Install with Custom Install secondary entry.
        app.wait_for("欢迎安装 Cherry Studio").unwrap();
        app.wait_for("您的全能 AI 工作站").unwrap();
        app.wait_for("立即安装").unwrap();

        // Enter Custom Install route and return back cleanly.
        app.press("自定义安装").unwrap();
        app.wait_for("安装目录").unwrap();
        app.press("返回").unwrap();
        app.wait_for("欢迎安装 Cherry Studio").unwrap();

        // Switch language toggle to English and start One-Click Install.
        app.press("EN").unwrap();
        app.wait_for("Install Cherry Studio").unwrap();
        app.press("Install Now").unwrap();
        app.wait_for("Installing Cherry Studio").unwrap();

        let payload = started_payload
            .lock()
            .unwrap()
            .clone()
            .expect("clicking Install Now must post startInstall to HostChannel");
        assert_eq!(
            payload.get("installDir").and_then(Value::as_str),
            Some(r"C:\Users\Alice\AppData\Local\Programs\Cherry Studio")
        );

        // Stream completion from host -> must display Done button and trigger host close on press.
        channel
            .send(
                "progress",
                json!({
                    "phase": "completed",
                    "fraction": 1.0,
                    "message": "Done",
                    "detail": null,
                    "isDone": true,
                    "isError": false
                }),
            )
            .unwrap();
        app.wait_for("Installation Complete").unwrap();
        app.press("Done").unwrap();
        let closed = closed_payload
            .lock()
            .unwrap()
            .clone()
            .expect("clicking Done must post close to HostChannel");
        assert_eq!(closed.get("ok").and_then(Value::as_bool), Some(true));
    }

    #[test]
    fn progress_error_keeps_partial_progress_and_shows_localized_close_button() {
        let mut params = Map::new();
        params.insert("mode".into(), json!("progress"));
        params.insert("operation".into(), json!("update"));
        params.insert("locale".into(), json!("zh"));
        params.insert("version".into(), json!("2.3.1"));

        let (mut app, channel) = start_headless_ui(params);
        let closed_payload: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
        let close_slot = Arc::clone(&closed_payload);
        channel.handle("close", move |call| {
            *close_slot.lock().unwrap() = Some(call.data().clone());
            call.resolve(json!({ "ok": true }));
        });
        app.wait_for("正在更新 Cherry Studio").unwrap();

        channel
            .send(
                "progress",
                json!({
                    "phase": "verifying",
                    "fraction": 0.35,
                    "message": "Verifying...",
                    "detail": null,
                    "isDone": false,
                    "isError": false
                }),
            )
            .unwrap();
        app.wait_for("正在校验文件… 35%").unwrap();

        channel
            .send(
                "progress",
                json!({
                    "phase": "failed",
                    "fraction": null,
                    "message": "Manifest signature mismatch",
                    "detail": null,
                    "isDone": false,
                    "isError": true
                }),
            )
            .unwrap();
        app.wait_for("更新未能完成").unwrap();
        app.wait_for("Manifest signature mismatch").unwrap();
        app.press("关闭").unwrap();
        let closed = closed_payload
            .lock()
            .unwrap()
            .clone()
            .expect("clicking Close on error must post close to HostChannel");
        assert_eq!(closed.get("ok").and_then(Value::as_bool), Some(false));
    }

    #[test]
    fn uninstall_dialog_uses_unambiguous_unchecked_delete_copy_and_posts_choice() {
        let mut params = Map::new();
        params.insert("mode".into(), json!("uninstall"));
        params.insert("operation".into(), json!("uninstall"));
        params.insert("locale".into(), json!("zh"));
        params.insert("installDir".into(), json!(r"C:\Users\Alice\AppData\Local\Programs\Cherry Studio"));

        let (mut app, channel) = start_headless_ui(params);
        let choice_payload: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
        let slot = Arc::clone(&choice_payload);
        channel.handle("confirmUninstall", move |call| {
            *slot.lock().unwrap() = Some(call.data().clone());
            call.resolve(json!({ "started": true }));
        });

        app.wait_for("卸载 Cherry Studio").unwrap();
        app.wait_for("同时删除本地用户数据与聊天记录").unwrap();
        app.wait_for("默认保留您的聊天记录、模型配置与知识库数据，重新安装后可继续使用。")
            .unwrap();

        app.press("确认卸载").unwrap();
        app.wait_for("正在卸载 Cherry Studio").unwrap();

        let payload = choice_payload
            .lock()
            .unwrap()
            .clone()
            .expect("confirmUninstall must be sent to HostChannel");
        assert_eq!(payload.get("confirmed").and_then(Value::as_bool), Some(true));
        assert_eq!(
            payload.get("removeUserData").and_then(Value::as_bool),
            Some(false)
        );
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
        let mut params = Map::new();
        params.insert("mode".into(), json!("progress"));
        params.insert("operation".into(), json!("update"));
        params.insert("locale".into(), json!("zh"));

        let (mut app, channel) = start_headless_ui(params);
        let bridge = Arc::new((Mutex::new(SharedBridgeState::default()), Condvar::new()));
        bridge.0.lock().unwrap().window_active = true;
        install_common_handlers(&channel, Arc::clone(&bridge));

        let worker_ch = channel.clone();
        let worker_br = Arc::clone(&bridge);
        let worker = std::thread::spawn(move || {
            let host = NshUiHost::with_channel(worker_ch, worker_br);
            host.prompt_blocking_processes(&[BlockingProcess {
                pid: 4242,
                name: "Cherry Studio.exe".to_string(),
            }])
        });

        app.wait_for("请先关闭以下占用进程").unwrap();
        app.press("强制关闭并继续").unwrap();

        let action = worker.join().unwrap().unwrap();
        assert_eq!(action, LockAction::ForceClose);
    }
}
