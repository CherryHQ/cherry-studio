use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[cfg(not(windows))]
use crate::error::InstallerError;
use crate::error::Result;
use crate::state::{InstallScope, InstallState};
use crate::ui_contract::BlockingProcess;
use crate::{
    APP_NAME, LAUNCHER_EXE_NAME, STATE_FILE_NAME, UNINSTALL_REG_GUID, UPDATER_EXE_NAME,
    VERSIONS_DIR_NAME,
};
#[cfg(not(windows))]
use crate::{APP_DESCRIPTION, APP_ID, PROTOCOL_SCHEME};

#[derive(Debug, Clone)]
pub struct ShellRegistrationOptions {
    pub install_root: PathBuf,
    pub version: String,
    pub scope: InstallScope,
    pub create_desktop_shortcut: bool,
    pub create_start_menu_shortcut: bool,
    /// When `true` (in-place update), never recreate a Desktop shortcut the user deleted.
    pub preserve_deleted_desktop_shortcut: bool,
}

/// Trait abstracting host OS shell registration so unit tests never mutate the developer's
/// real Windows shortcuts or registry entries.
pub trait ShellRegistrar: Send + Sync {
    fn register(&self, opts: &ShellRegistrationOptions) -> Result<()>;
    fn unregister(&self, install_root: &Path, scope: InstallScope) -> Result<()>;
}

/// Production Windows shell registrar (writes real shortcuts, Uninstall key, and URL protocol).
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemShellRegistrar;

impl ShellRegistrar for SystemShellRegistrar {
    fn register(&self, opts: &ShellRegistrationOptions) -> Result<()> {
        register_windows_shell(opts)
    }

    fn unregister(&self, install_root: &Path, scope: InstallScope) -> Result<()> {
        unregister_windows_shell(install_root, scope)
    }
}

/// Isolated no-op registrar used by tests so `cargo test` never modifies host OS shell state.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopShellRegistrar;

impl ShellRegistrar for NoopShellRegistrar {
    fn register(&self, _opts: &ShellRegistrationOptions) -> Result<()> {
        Ok(())
    }

    fn unregister(&self, _install_root: &Path, _scope: InstallScope) -> Result<()> {
        Ok(())
    }
}

/// Build the Windows Apps & Features `UninstallString` / `QuietUninstallString` matching
/// `cherry-updater`'s positional `uninstall` subcommand.
pub fn format_uninstall_command(updater_exe: &Path, install_root: &Path, silent: bool) -> String {
    let updater_str = updater_exe.to_string_lossy();
    let root_str = install_root.to_string_lossy();
    if silent {
        format!("\"{updater_str}\" uninstall --silent --install-dir \"{root_str}\"")
    } else {
        format!("\"{updater_str}\" uninstall --install-dir \"{root_str}\"")
    }
}

/// Default per-user installation root (`%LOCALAPPDATA%\Programs\Cherry Studio` on Windows).
pub fn default_install_dir(scope: InstallScope) -> PathBuf {
    match scope {
        InstallScope::PerUser => {
            if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
                return PathBuf::from(local_app_data).join("Programs").join(APP_NAME);
            }
            if let Ok(home) = std::env::var("HOME") {
                return PathBuf::from(home).join("Applications").join(APP_NAME);
            }
            PathBuf::from(APP_NAME)
        }
        InstallScope::PerMachine => {
            if let Ok(program_files) = std::env::var("ProgramFiles") {
                return PathBuf::from(program_files).join(APP_NAME);
            }
            PathBuf::from("C:\\Program Files").join(APP_NAME)
        }
    }
}

/// Probe whether the current process can create and remove files in `dir` (or its nearest existing ancestor).
/// Used to decide whether UAC elevation is required before touching a user-chosen install directory.
pub fn is_directory_writable(dir: &Path) -> bool {
    let mut probe_parent = dir.to_path_buf();
    while !probe_parent.exists() {
        match probe_parent.parent() {
            Some(p) if !p.as_os_str().is_empty() => probe_parent = p.to_path_buf(),
            _ => return false,
        }
    }
    let probe = probe_parent.join(format!(".cherry-write-probe-{}", std::process::id()));
    match fs::File::create(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// Compute the stable launcher executable path (`<install_root>\Cherry Studio.exe`).
/// All OS integrations (Desktop/Start Menu shortcuts, Taskbar RelaunchCommand, Tray GUID,
/// login item, protocol registration, and `boot-config.json` `app.user_data_path`) anchor here.
pub fn launcher_exe_path(install_root: &Path) -> PathBuf {
    install_root.join(LAUNCHER_EXE_NAME)
}

pub fn updater_exe_path(install_root: &Path) -> PathBuf {
    install_root.join(UPDATER_EXE_NAME)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedInstall {
    pub install_dir: PathBuf,
    pub scope: InstallScope,
}

/// Returns `true` when `dir` looks like a live Cherry Studio installation (versioned Rust or flat NSIS).
pub fn looks_like_cherry_install(dir: &Path) -> bool {
    dir.is_dir()
        && (dir.join(STATE_FILE_NAME).is_file()
            || dir.join(LAUNCHER_EXE_NAME).is_file()
            || dir.join(VERSIONS_DIR_NAME).is_dir())
}

/// Returns `true` when `dir` contains a legacy flat NSIS installation that has not yet been
/// migrated to the versioned stub layout (`state.json` + `versions/`).
pub fn is_legacy_nsis_install(dir: &Path) -> bool {
    dir.is_dir()
        && !dir.join(STATE_FILE_NAME).is_file()
        && !dir.join(VERSIONS_DIR_NAME).is_dir()
        && dir.join(LAUNCHER_EXE_NAME).is_file()
        && (dir.join("resources").is_dir()
            || dir.join("Uninstall Cherry Studio.exe").is_file())
}

fn strip_windows_quotes_and_trailing_slash(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.len() <= 3 {
        return trimmed.to_string();
    }
    trimmed.trim_end_matches(['\\', '/']).to_string()
}

/// Extract an installation root directory from a Windows registry command/icon value such as:
/// - `"D:\Apps\Cherry Studio\Cherry Studio.exe" "%1"`
/// - `"D:\Apps\Cherry Studio\updater.exe" uninstall --install-dir "D:\Apps\Cherry Studio"`
/// - `D:\Apps\Cherry Studio\Cherry Studio.exe,0`
pub fn parse_install_dir_from_command(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let exe_str = if let Some(rest) = trimmed.strip_prefix('"') {
        rest.split('"').next()?
    } else {
        let without_icon_idx = trimmed
            .rsplit_once(',')
            .filter(|(_, idx)| idx.trim().chars().all(|c| c.is_ascii_digit() || c == '-'))
            .map(|(head, _)| head)
            .unwrap_or(trimmed);
        if let Some(pos) = without_icon_idx.to_ascii_lowercase().find(".exe") {
            &without_icon_idx[..pos + 4]
        } else {
            without_icon_idx.split_whitespace().next()?
        }
    };
    let clean = strip_windows_quotes_and_trailing_slash(exe_str);
    if clean.is_empty() {
        return None;
    }
    let sep_pos = clean.rfind(['\\', '/'])?;
    let parent = &clean[..sep_pos];
    if parent.is_empty() {
        None
    } else {
        Some(PathBuf::from(parent))
    }
}

fn infer_scope_from_path(dir: &Path) -> InstallScope {
    if let Ok(state) = InstallState::load(dir) {
        return state.install_scope;
    }
    let lower = dir.to_string_lossy().to_ascii_lowercase();
    if let Ok(pf) = std::env::var("ProgramFiles")
        && !pf.is_empty()
        && lower.starts_with(&pf.to_ascii_lowercase())
    {
        return InstallScope::PerMachine;
    }
    if lower.starts_with("c:\\program files") {
        InstallScope::PerMachine
    } else {
        InstallScope::PerUser
    }
}

/// Resolve Cherry Studio's shared `boot-config.json` (`~/.cherrystudio/boot-config.json`).
pub fn default_boot_config_path() -> Option<PathBuf> {
    let home = std::env::var("USERPROFILE")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| std::env::var("HOME").ok().filter(|v| !v.trim().is_empty()))?;
    Some(PathBuf::from(home).join(".cherrystudio").join("boot-config.json"))
}

/// Inspect Cherry Studio's `boot-config.json` (`app.user_data_path` map keyed by executable path)
/// to recover a previously installed directory even if Windows Registry entries are absent.
pub fn detect_install_from_boot_config(boot_config_path: &Path) -> Option<DetectedInstall> {
    let raw = fs::read_to_string(boot_config_path).ok()?;
    let json: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let map = json.get("app.user_data_path")?.as_object()?;

    let default_user_lower = default_install_dir(InstallScope::PerUser)
        .to_string_lossy()
        .to_ascii_lowercase();
    let mut candidates: Vec<(bool, bool, String, DetectedInstall)> = Vec::new();

    for exe_key in map.keys() {
        let lower_key = exe_key.to_ascii_lowercase();
        if lower_key.contains("cherry-studio-portable") {
            continue;
        }
        let Some(sep) = exe_key.rfind(['\\', '/']) else {
            continue;
        };
        let file_name = &exe_key[sep + 1..];
        if !file_name.eq_ignore_ascii_case(LAUNCHER_EXE_NAME) {
            continue;
        }
        let dir_str = strip_windows_quotes_and_trailing_slash(&exe_key[..sep]);
        if dir_str.is_empty() {
            continue;
        }
        let dir = PathBuf::from(&dir_str);
        if !looks_like_cherry_install(&dir) {
            continue;
        }
        let has_state = dir.join(STATE_FILE_NAME).is_file();
        let is_custom = dir_str.to_ascii_lowercase() != default_user_lower;
        let scope = infer_scope_from_path(&dir);
        candidates.push((
            has_state,
            is_custom,
            dir_str.to_ascii_lowercase(),
            DetectedInstall {
                install_dir: dir,
                scope,
            },
        ));
    }

    // Prefer versioned Rust installs, then custom non-default paths, then deterministic order.
    candidates.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)).then(a.2.cmp(&b.2)));
    candidates.into_iter().next().map(|(_, _, _, det)| det)
}

/// Detect an existing Cherry Studio installation so Setup can default both One-Click Install and
/// Custom Install to the user's current directory and scope.
/// Checks: (1) Windows Registry Uninstall / NSIS `Software\{GUID}` / `cherrystudio://` keys,
/// (2) `~/.cherrystudio/boot-config.json` `app.user_data_path`, (3) default per-user/per-machine paths.
pub fn detect_existing_installation(preferred_scope: Option<InstallScope>) -> Option<DetectedInstall> {
    #[cfg(windows)]
    {
        if let Some(found) = win32_impl::detect_existing_installation_registry_impl(preferred_scope)
        {
            return Some(found);
        }
    }

    if let Some(boot_cfg) = default_boot_config_path()
        && let Some(found) = detect_install_from_boot_config(&boot_cfg)
    {
        return Some(found);
    }

    let scopes = match preferred_scope {
        Some(InstallScope::PerMachine) => [InstallScope::PerMachine, InstallScope::PerUser],
        _ => [InstallScope::PerUser, InstallScope::PerMachine],
    };
    for scope in scopes {
        let dir = default_install_dir(scope);
        if looks_like_cherry_install(&dir) {
            return Some(DetectedInstall {
                scope: infer_scope_from_path(&dir),
                install_dir: dir,
            });
        }
    }

    None
}

/// Register or update Windows shortcuts (with `System.AppUserModel.ID`), `cherrystudio://`
/// protocol handler, and Add/Remove Programs Uninstall registry entry.
pub fn register_windows_shell(opts: &ShellRegistrationOptions) -> Result<()> {
    #[cfg(windows)]
    {
        win32_impl::register_windows_shell_impl(opts)
    }
    #[cfg(not(windows))]
    {
        let _ = (
            opts,
            APP_ID,
            APP_DESCRIPTION,
            PROTOCOL_SCHEME,
            UNINSTALL_REG_GUID,
        );
        Ok(())
    }
}

/// Remove Desktop/Start Menu shortcuts, Uninstall registry entry, and protocol handler on uninstall.
pub fn unregister_windows_shell(install_root: &Path, scope: InstallScope) -> Result<()> {
    #[cfg(windows)]
    {
        win32_impl::unregister_windows_shell_impl(install_root, scope)
    }
    #[cfg(not(windows))]
    {
        let _ = (install_root, scope);
        Ok(())
    }
}

/// Schedule a locked file (e.g. running `updater.exe` during uninstall) for deletion on reboot.
pub fn schedule_delete_on_reboot(path: &Path) -> bool {
    #[cfg(windows)]
    {
        win32_impl::schedule_delete_on_reboot_impl(path)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

/// Query Windows Restart Manager for running processes locking files under `paths`.
pub fn find_blocking_processes(paths: &[PathBuf]) -> Vec<BlockingProcess> {
    #[cfg(windows)]
    {
        win32_impl::find_blocking_processes_impl(paths)
    }
    #[cfg(not(windows))]
    {
        let _ = paths;
        Vec::new()
    }
}

/// Wait for an exiting process (such as the Electron main process during `apply`) to terminate.
/// Returns `true` when the process has exited within `timeout` (or was already gone).
pub fn wait_for_pid_exit(pid: u32, timeout: Duration) -> bool {
    if pid == 0 || pid == std::process::id() {
        return true;
    }
    #[cfg(windows)]
    {
        win32_impl::wait_for_pid_exit_impl(pid, timeout)
    }
    #[cfg(not(windows))]
    {
        let _ = (pid, timeout);
        true
    }
}

/// Best-effort force termination of blocking processes chosen by the user in the lock prompt.
pub fn terminate_processes(pids: &[u32]) {
    #[cfg(windows)]
    {
        win32_impl::terminate_processes_impl(pids);
    }
    #[cfg(not(windows))]
    {
        let _ = pids;
    }
}

/// Resolve the default Electron `userData` directory (`%APPDATA%\CherryStudio` on Windows).
pub fn default_electron_user_data_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var("APPDATA")
            .ok()
            .map(|p| PathBuf::from(p).join("CherryStudio"))
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// Grant `BUILTIN\Users` modify permission on a dedicated `%ProgramData%\Cherry Studio\state\<hash>`
/// directory during elevated per-machine install so unelevated launches can confirm boot and roll back.
pub fn grant_users_modify_on_state_dir(dir: &Path) {
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("icacls")
            .arg(dir)
            .args(["/grant", "*S-1-5-32-545:(OI)(CI)M", "/T", "/Q"])
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
    }
}

/// Re-launch the current executable with UAC elevation (`ShellExecuteExW("runas")`) on Windows,
/// waiting for the elevated child process to exit and propagating any non-zero exit code.
pub fn relaunch_elevated(args: &[String]) -> Result<()> {
    #[cfg(windows)]
    {
        win32_impl::relaunch_elevated_impl(args)
    }
    #[cfg(not(windows))]
    {
        let _ = args;
        Err(InstallerError::ElevationRequired(PathBuf::from(
            "elevation is only supported on Windows",
        )))
    }
}

#[cfg(windows)]
mod win32_impl {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};

    use windows::Win32::Foundation::{
        CloseHandle, ERROR_MORE_DATA, ERROR_SUCCESS, HWND, WAIT_OBJECT_0,
    };
    use windows::Win32::Storage::FileSystem::{MOVEFILE_DELAY_UNTIL_REBOOT, MoveFileExW};
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoUninitialize, IPersistFile,
    };
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY,
        KEY_WRITE, REG_EXPAND_SZ, REG_OPTION_NON_VOLATILE, REG_SAM_FLAGS, REG_SZ, REG_VALUE_TYPE,
        RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegOpenKeyExW, RegQueryValueExW,
        RegSetValueExW,
    };
    use windows::Win32::System::RestartManager::{
        CCH_RM_SESSION_KEY, RM_PROCESS_INFO, RmEndSession, RmGetList, RmRegisterResources,
        RmStartSession,
    };
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, INFINITE, OpenProcess, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
        TerminateProcess, WaitForSingleObject,
    };
    use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, PROPERTYKEY};
    use windows::Win32::UI::Shell::{
        IShellLinkW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW, ShellLink,
    };
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    use windows::core::{GUID, Interface, PCWSTR, PROPVARIANT, PWSTR};

    use super::{
        DetectedInstall, ShellRegistrationOptions, format_uninstall_command, launcher_exe_path,
        looks_like_cherry_install, parse_install_dir_from_command,
        strip_windows_quotes_and_trailing_slash, updater_exe_path,
    };
    use crate::error::{InstallerError, Result};
    use crate::state::InstallScope;
    use crate::ui_contract::BlockingProcess;
    use crate::{APP_DESCRIPTION, APP_ID, APP_NAME, PROTOCOL_SCHEME, UNINSTALL_REG_GUID};

    /// `PKEY_AppUserModel_ID` = `{9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3}`, pid `5`.
    const PKEY_APP_USER_MODEL_ID: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3),
        pid: 5,
    };

    fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
        s.as_ref().encode_wide().chain(Some(0)).collect()
    }

    fn shortcut_paths(scope: InstallScope) -> (Option<PathBuf>, Option<PathBuf>) {
        let lnk_name = format!("{APP_NAME}.lnk");
        match scope {
            InstallScope::PerUser => {
                let desktop = std::env::var("USERPROFILE")
                    .ok()
                    .map(|p| PathBuf::from(p).join("Desktop").join(&lnk_name));
                let start_menu = std::env::var("APPDATA").ok().map(|p| {
                    PathBuf::from(p)
                        .join("Microsoft")
                        .join("Windows")
                        .join("Start Menu")
                        .join("Programs")
                        .join(&lnk_name)
                });
                (desktop, start_menu)
            }
            InstallScope::PerMachine => {
                let desktop = std::env::var("PUBLIC")
                    .ok()
                    .map(|p| PathBuf::from(p).join("Desktop").join(&lnk_name));
                let start_menu = std::env::var("ProgramData").ok().map(|p| {
                    PathBuf::from(p)
                        .join("Microsoft")
                        .join("Windows")
                        .join("Start Menu")
                        .join("Programs")
                        .join(&lnk_name)
                });
                (desktop, start_menu)
            }
        }
    }

    fn write_shortcut_with_aumid(
        lnk_path: &Path,
        target_exe: &Path,
        working_dir: &Path,
    ) -> Result<()> {
        if let Some(parent) = lnk_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| InstallerError::io(parent, e))?;
        }
        unsafe {
            let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let should_uninit = hr.is_ok();
            let result = (|| -> Result<()> {
                let link: IShellLinkW =
                    CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(|e| {
                        InstallerError::io(lnk_path, std::io::Error::other(e.to_string()))
                    })?;
                let target_w = wide(target_exe);
                let dir_w = wide(working_dir);
                let desc_w = wide(APP_DESCRIPTION);
                link.SetPath(PCWSTR(target_w.as_ptr())).map_err(|e| {
                    InstallerError::io(lnk_path, std::io::Error::other(e.to_string()))
                })?;
                link.SetWorkingDirectory(PCWSTR(dir_w.as_ptr()))
                    .map_err(|e| {
                        InstallerError::io(lnk_path, std::io::Error::other(e.to_string()))
                    })?;
                link.SetIconLocation(PCWSTR(target_w.as_ptr()), 0)
                    .map_err(|e| {
                        InstallerError::io(lnk_path, std::io::Error::other(e.to_string()))
                    })?;
                link.SetDescription(PCWSTR(desc_w.as_ptr())).map_err(|e| {
                    InstallerError::io(lnk_path, std::io::Error::other(e.to_string()))
                })?;

                let store: IPropertyStore = link.cast().map_err(|e| {
                    InstallerError::io(lnk_path, std::io::Error::other(e.to_string()))
                })?;
                let aumid_pv = PROPVARIANT::from(APP_ID);
                store
                    .SetValue(&PKEY_APP_USER_MODEL_ID, &aumid_pv)
                    .map_err(|e| {
                        InstallerError::io(lnk_path, std::io::Error::other(e.to_string()))
                    })?;
                store.Commit().map_err(|e| {
                    InstallerError::io(lnk_path, std::io::Error::other(e.to_string()))
                })?;

                let persist: IPersistFile = link.cast().map_err(|e| {
                    InstallerError::io(lnk_path, std::io::Error::other(e.to_string()))
                })?;
                let lnk_w = wide(lnk_path);
                persist.Save(PCWSTR(lnk_w.as_ptr()), true).map_err(|e| {
                    InstallerError::io(lnk_path, std::io::Error::other(e.to_string()))
                })?;
                Ok(())
            })();
            if should_uninit {
                CoUninitialize();
            }
            result
        }
    }

    fn reg_get_sz(
        root: HKEY,
        subkey: &str,
        name: Option<&str>,
        view: REG_SAM_FLAGS,
    ) -> Option<String> {
        let subkey_w = wide(subkey);
        let name_w = name.map(wide);
        unsafe {
            let mut hkey = HKEY::default();
            if RegOpenKeyExW(
                root,
                PCWSTR(subkey_w.as_ptr()),
                0,
                KEY_READ | view,
                &mut hkey,
            ) != ERROR_SUCCESS
            {
                return None;
            }
            let val_name = name_w
                .as_ref()
                .map(|v| PCWSTR(v.as_ptr()))
                .unwrap_or(PCWSTR::null());
            let mut val_type = REG_VALUE_TYPE(0);
            let mut byte_len: u32 = 0;
            let status = RegQueryValueExW(
                hkey,
                val_name,
                None,
                Some(&mut val_type),
                None,
                Some(&mut byte_len),
            );
            if status != ERROR_SUCCESS
                || byte_len == 0
                || (val_type != REG_SZ && val_type != REG_EXPAND_SZ)
            {
                let _ = RegCloseKey(hkey);
                return None;
            }
            let mut buf = vec![0u8; byte_len as usize];
            let read_status = RegQueryValueExW(
                hkey,
                val_name,
                None,
                Some(&mut val_type),
                Some(buf.as_mut_ptr()),
                Some(&mut byte_len),
            );
            let _ = RegCloseKey(hkey);
            if read_status != ERROR_SUCCESS {
                return None;
            }
            let words: Vec<u16> = buf[..(byte_len as usize / 2) * 2]
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            let end = words.iter().position(|&c| c == 0).unwrap_or(words.len());
            let value = String::from_utf16_lossy(&words[..end]).trim().to_string();
            if value.is_empty() { None } else { Some(value) }
        }
    }

    pub(super) fn detect_existing_installation_registry_impl(
        preferred_scope: Option<InstallScope>,
    ) -> Option<DetectedInstall> {
        let hives = match preferred_scope {
            Some(InstallScope::PerMachine) => [
                (HKEY_LOCAL_MACHINE, InstallScope::PerMachine),
                (HKEY_CURRENT_USER, InstallScope::PerUser),
            ],
            _ => [
                (HKEY_CURRENT_USER, InstallScope::PerUser),
                (HKEY_LOCAL_MACHINE, InstallScope::PerMachine),
            ],
        };
        let uninstall_key = format!(
            "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{UNINSTALL_REG_GUID}"
        );
        let nsis_key = format!("Software\\{UNINSTALL_REG_GUID}");
        let proto_cmd_key = format!("Software\\Classes\\{PROTOCOL_SCHEME}\\shell\\open\\command");

        for (hive, hive_scope) in hives {
            for view in [KEY_WOW64_64KEY, KEY_WOW64_32KEY] {
                let mut candidates: Vec<PathBuf> = Vec::new();
                if let Some(loc) = reg_get_sz(hive, &uninstall_key, Some("InstallLocation"), view) {
                    let clean = strip_windows_quotes_and_trailing_slash(&loc);
                    if !clean.is_empty() {
                        candidates.push(PathBuf::from(clean));
                    }
                }
                if let Some(loc) = reg_get_sz(hive, &nsis_key, Some("InstallLocation"), view) {
                    let clean = strip_windows_quotes_and_trailing_slash(&loc);
                    if !clean.is_empty() {
                        candidates.push(PathBuf::from(clean));
                    }
                }
                for value_name in ["DisplayIcon", "UninstallString"] {
                    if let Some(raw) = reg_get_sz(hive, &uninstall_key, Some(value_name), view)
                        && let Some(dir) = parse_install_dir_from_command(&raw)
                    {
                        candidates.push(dir);
                    }
                }
                if let Some(raw) = reg_get_sz(hive, &proto_cmd_key, None, view)
                    && let Some(dir) = parse_install_dir_from_command(&raw)
                {
                    candidates.push(dir);
                }

                for dir in candidates {
                    if looks_like_cherry_install(&dir) {
                        let scope = crate::state::InstallState::load(&dir)
                            .map(|s| s.install_scope)
                            .unwrap_or(hive_scope);
                        return Some(DetectedInstall {
                            install_dir: dir,
                            scope,
                        });
                    }
                }
            }
        }
        None
    }

    fn reg_set_sz(root: HKEY, subkey: &str, name: Option<&str>, value: &str) -> Result<()> {
        let subkey_w = wide(subkey);
        let name_w = name.map(wide);
        let val_w = wide(value);
        unsafe {
            let mut hkey = HKEY::default();
            RegCreateKeyExW(
                root,
                PCWSTR(subkey_w.as_ptr()),
                0,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE,
                None,
                &mut hkey,
                None,
            )
            .ok()
            .map_err(|e| InstallerError::RawIo(std::io::Error::other(e.to_string())))?;

            let bytes = std::slice::from_raw_parts(
                val_w.as_ptr() as *const u8,
                val_w.len() * std::mem::size_of::<u16>(),
            );
            let res = RegSetValueExW(
                hkey,
                name_w
                    .as_ref()
                    .map(|v| PCWSTR(v.as_ptr()))
                    .unwrap_or(PCWSTR::null()),
                0,
                REG_SZ,
                Some(bytes),
            );
            let _ = RegCloseKey(hkey);
            res.ok()
                .map_err(|e| InstallerError::RawIo(std::io::Error::other(e.to_string())))?;
        }
        Ok(())
    }

    pub(super) fn register_windows_shell_impl(opts: &ShellRegistrationOptions) -> Result<()> {
        let stub = launcher_exe_path(&opts.install_root);
        let updater = updater_exe_path(&opts.install_root);
        let (desktop_lnk, start_menu_lnk) = shortcut_paths(opts.scope);

        if opts.create_desktop_shortcut
            && let Some(desktop) = desktop_lnk
            && (!opts.preserve_deleted_desktop_shortcut || desktop.exists())
        {
            write_shortcut_with_aumid(&desktop, &stub, &opts.install_root)?;
        }
        if opts.create_start_menu_shortcut
            && let Some(start_menu) = start_menu_lnk
        {
            write_shortcut_with_aumid(&start_menu, &stub, &opts.install_root)?;
        }

        let hive = match opts.scope {
            InstallScope::PerUser => HKEY_CURRENT_USER,
            InstallScope::PerMachine => HKEY_LOCAL_MACHINE,
        };

        // Add/Remove Programs Uninstall entry anchored to the stable stub & updater.
        let uninstall_key = format!(
            "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{UNINSTALL_REG_GUID}"
        );
        let stub_str = stub.to_string_lossy();
        let root_str = opts.install_root.to_string_lossy();
        reg_set_sz(hive, &uninstall_key, Some("DisplayName"), APP_NAME)?;
        reg_set_sz(hive, &uninstall_key, Some("DisplayVersion"), &opts.version)?;
        reg_set_sz(hive, &uninstall_key, Some("Publisher"), "CherryHQ")?;
        reg_set_sz(
            hive,
            &uninstall_key,
            Some("DisplayIcon"),
            &format!("{stub_str},0"),
        )?;
        reg_set_sz(hive, &uninstall_key, Some("InstallLocation"), &root_str)?;
        reg_set_sz(
            hive,
            &uninstall_key,
            Some("UninstallString"),
            &format_uninstall_command(&updater, &opts.install_root, false),
        )?;
        reg_set_sz(
            hive,
            &uninstall_key,
            Some("QuietUninstallString"),
            &format_uninstall_command(&updater, &opts.install_root, true),
        )?;
        // Mirror electron-builder NSIS's `Software\{GUID}\InstallLocation` for full backward compatibility.
        let legacy_loc_key = format!("Software\\{UNINSTALL_REG_GUID}");
        reg_set_sz(hive, &legacy_loc_key, Some("InstallLocation"), &root_str)?;

        // Register `cherrystudio://` URL protocol anchored to the stable stub.
        let proto_key = format!("Software\\Classes\\{PROTOCOL_SCHEME}");
        reg_set_sz(hive, &proto_key, None, "URL:Cherry Studio Protocol")?;
        reg_set_sz(hive, &proto_key, Some("URL Protocol"), "")?;
        reg_set_sz(
            hive,
            &format!("{proto_key}\\DefaultIcon"),
            None,
            &format!("\"{stub_str}\",0"),
        )?;
        reg_set_sz(
            hive,
            &format!("{proto_key}\\shell\\open\\command"),
            None,
            &format!("\"{stub_str}\" \"%1\""),
        )?;

        Ok(())
    }

    pub(super) fn unregister_windows_shell_impl(
        _install_root: &Path,
        scope: InstallScope,
    ) -> Result<()> {
        let (desktop_lnk, start_menu_lnk) = shortcut_paths(scope);
        if let Some(desktop) = desktop_lnk {
            let _ = std::fs::remove_file(desktop);
        }
        if let Some(start_menu) = start_menu_lnk {
            let _ = std::fs::remove_file(start_menu);
        }

        let hive = match scope {
            InstallScope::PerUser => HKEY_CURRENT_USER,
            InstallScope::PerMachine => HKEY_LOCAL_MACHINE,
        };
        let uninstall_key = wide(format!(
            "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{UNINSTALL_REG_GUID}"
        ));
        let legacy_loc_key = wide(format!("Software\\{UNINSTALL_REG_GUID}"));
        let proto_key = wide(format!("Software\\Classes\\{PROTOCOL_SCHEME}"));
        unsafe {
            let _ = RegDeleteTreeW(hive, PCWSTR(uninstall_key.as_ptr()));
            let _ = RegDeleteTreeW(hive, PCWSTR(legacy_loc_key.as_ptr()));
            let _ = RegDeleteTreeW(hive, PCWSTR(proto_key.as_ptr()));
        }
        Ok(())
    }

    pub(super) fn schedule_delete_on_reboot_impl(path: &Path) -> bool {
        let path_w = wide(path);
        unsafe {
            MoveFileExW(
                PCWSTR(path_w.as_ptr()),
                PCWSTR::null(),
                MOVEFILE_DELAY_UNTIL_REBOOT,
            )
            .is_ok()
        }
    }

    pub(super) fn find_blocking_processes_impl(paths: &[PathBuf]) -> Vec<BlockingProcess> {
        // Windows Restart Manager rejects directory paths with ERROR_ACCESS_DENIED; pass files only.
        let file_paths: Vec<&PathBuf> = paths.iter().filter(|p| p.is_file()).collect();
        if file_paths.is_empty() {
            return Vec::new();
        }
        unsafe {
            let mut session: u32 = 0;
            let mut session_key = [0u16; (CCH_RM_SESSION_KEY + 1) as usize];
            if RmStartSession(&mut session, 0, PWSTR(session_key.as_mut_ptr())) != ERROR_SUCCESS {
                return Vec::new();
            }
            let wide_paths: Vec<Vec<u16>> = file_paths.iter().map(|p| wide(p)).collect();
            let ptrs: Vec<PCWSTR> = wide_paths.iter().map(|v| PCWSTR(v.as_ptr())).collect();
            let mut result = Vec::new();
            if RmRegisterResources(session, Some(&ptrs), None, None) == ERROR_SUCCESS {
                let mut needed: u32 = 0;
                let mut count: u32 = 0;
                let mut reboot_reasons: u32 = 0;
                let status = RmGetList(session, &mut needed, &mut count, None, &mut reboot_reasons);
                if status == ERROR_MORE_DATA && needed > 0 {
                    let mut infos = vec![RM_PROCESS_INFO::default(); needed as usize];
                    count = needed;
                    if RmGetList(
                        session,
                        &mut needed,
                        &mut count,
                        Some(infos.as_mut_ptr()),
                        &mut reboot_reasons,
                    ) == ERROR_SUCCESS
                    {
                        let mut seen_pids = std::collections::HashSet::new();
                        for info in &infos[..count as usize] {
                            let pid = info.Process.dwProcessId;
                            if !seen_pids.insert(pid) {
                                continue;
                            }
                            let end = info
                                .strAppName
                                .iter()
                                .position(|&c| c == 0)
                                .unwrap_or(info.strAppName.len());
                            let name = String::from_utf16_lossy(&info.strAppName[..end]);
                            result.push(BlockingProcess { pid, name });
                        }
                    }
                }
            }
            let _ = RmEndSession(session);
            result
        }
    }

    pub(super) fn wait_for_pid_exit_impl(pid: u32, timeout: std::time::Duration) -> bool {
        unsafe {
            let Ok(handle) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) else {
                return true;
            };
            let ms = timeout.as_millis().min(u32::MAX as u128) as u32;
            let status = WaitForSingleObject(handle, ms);
            let _ = CloseHandle(handle);
            status == WAIT_OBJECT_0
        }
    }

    pub(super) fn terminate_processes_impl(pids: &[u32]) {
        let self_pid = std::process::id();
        let mut handles = Vec::new();
        for &pid in pids {
            if pid == 0 || pid == self_pid {
                continue;
            }
            unsafe {
                if let Ok(handle) =
                    OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, false, pid)
                {
                    let _ = TerminateProcess(handle, 1);
                    handles.push(handle);
                } else if let Ok(handle) = OpenProcess(PROCESS_TERMINATE, false, pid) {
                    let _ = TerminateProcess(handle, 1);
                    let _ = CloseHandle(handle);
                }
            }
        }
        // Wait for each terminated process to finish exiting so Windows releases its file locks.
        for handle in handles {
            unsafe {
                let _ = WaitForSingleObject(handle, 5_000);
                let _ = CloseHandle(handle);
            }
        }
    }

    pub(super) fn relaunch_elevated_impl(args: &[String]) -> Result<()> {
        let exe = std::env::current_exe()?;
        let verb_w = wide("runas");
        let exe_w = wide(&exe);
        let joined_args = args
            .iter()
            .map(|a| {
                if a.contains(' ') {
                    format!("\"{a}\"")
                } else {
                    a.clone()
                }
            })
            .collect::<Vec<_>>()
            .join(" ");
        let args_w = wide(&joined_args);
        unsafe {
            let mut sei = SHELLEXECUTEINFOW {
                cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
                fMask: SEE_MASK_NOCLOSEPROCESS,
                hwnd: HWND::default(),
                lpVerb: PCWSTR(verb_w.as_ptr()),
                lpFile: PCWSTR(exe_w.as_ptr()),
                lpParameters: PCWSTR(args_w.as_ptr()),
                nShow: SW_SHOWNORMAL.0,
                ..Default::default()
            };
            if ShellExecuteExW(&mut sei).is_err() {
                return Err(InstallerError::ElevationRequired(exe));
            }
            if !sei.hProcess.is_invalid() {
                let _ = WaitForSingleObject(sei.hProcess, INFINITE);
                let mut exit_code: u32 = 1;
                let got_code = GetExitCodeProcess(sei.hProcess, &mut exit_code).is_ok();
                let _ = CloseHandle(sei.hProcess);
                if !got_code || exit_code != 0 {
                    return Err(InstallerError::RawIo(std::io::Error::other(format!(
                        "elevated child process exited with code {exit_code}"
                    ))));
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_uninstall_commands_using_positional_subcommand() {
        let updater = PathBuf::from(r"C:\Users\Alice\AppData\Local\Programs\Cherry Studio\updater.exe");
        let root = PathBuf::from(r"C:\Users\Alice\AppData\Local\Programs\Cherry Studio");

        assert_eq!(
            format_uninstall_command(&updater, &root, false),
            r#""C:\Users\Alice\AppData\Local\Programs\Cherry Studio\updater.exe" uninstall --install-dir "C:\Users\Alice\AppData\Local\Programs\Cherry Studio""#
        );
        assert_eq!(
            format_uninstall_command(&updater, &root, true),
            r#""C:\Users\Alice\AppData\Local\Programs\Cherry Studio\updater.exe" uninstall --silent --install-dir "C:\Users\Alice\AppData\Local\Programs\Cherry Studio""#
        );
    }

    #[test]
    fn parses_install_dir_from_registry_commands_and_icons() {
        assert_eq!(
            parse_install_dir_from_command(r#""D:\Apps\Cherry Studio\Cherry Studio.exe" "%1""#),
            Some(PathBuf::from(r"D:\Apps\Cherry Studio"))
        );
        assert_eq!(
            parse_install_dir_from_command(
                r#""D:\Apps\Cherry Studio\updater.exe" uninstall --install-dir "D:\Apps\Cherry Studio""#
            ),
            Some(PathBuf::from(r"D:\Apps\Cherry Studio"))
        );
        assert_eq!(
            parse_install_dir_from_command(r"D:\Apps\Cherry Studio\Cherry Studio.exe,0"),
            Some(PathBuf::from(r"D:\Apps\Cherry Studio"))
        );
        assert_eq!(
            parse_install_dir_from_command(r#""C:\Program Files\Cherry Studio\Cherry Studio.exe",0"#),
            Some(PathBuf::from(r"C:\Program Files\Cherry Studio"))
        );
    }

    #[test]
    fn detects_custom_install_from_boot_config_and_identifies_legacy_nsis() {
        let tmp = tempfile::tempdir().unwrap();
        let custom_dir = tmp.path().join("CustomCherry");
        fs::create_dir_all(custom_dir.join("resources")).unwrap();
        fs::write(custom_dir.join(LAUNCHER_EXE_NAME), b"nsis-exe").unwrap();
        assert!(looks_like_cherry_install(&custom_dir));
        assert!(is_legacy_nsis_install(&custom_dir));

        let boot_cfg = tmp.path().join("boot-config.json");
        let exe_key = custom_dir.join(LAUNCHER_EXE_NAME).to_string_lossy().into_owned();
        let payload = serde_json::json!({
            "app.user_data_path": {
                "/tmp/portable/cherry-studio-portable.exe": "/tmp/portable/data",
                exe_key: "/tmp/custom-data"
            }
        });
        fs::write(&boot_cfg, serde_json::to_string(&payload).unwrap()).unwrap();

        let detected = detect_install_from_boot_config(&boot_cfg).expect("should detect custom dir");
        assert_eq!(detected.install_dir, custom_dir);
        assert_eq!(detected.scope, InstallScope::PerUser);

        // Once state.json exists, it is no longer classified as legacy flat NSIS.
        let state = InstallState::new_initial("2.3.0", "latest", "x64", InstallScope::PerMachine);
        fs::write(
            custom_dir.join(STATE_FILE_NAME),
            serde_json::to_string(&state).unwrap(),
        )
        .unwrap();
        assert!(!is_legacy_nsis_install(&custom_dir));
        let detected_after = detect_install_from_boot_config(&boot_cfg).unwrap();
        assert_eq!(detected_after.scope, InstallScope::PerMachine);
    }
}
