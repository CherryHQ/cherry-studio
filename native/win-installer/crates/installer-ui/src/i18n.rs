use crate::OperationKind;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Locale {
    Zh,
    En,
}

impl Locale {
    pub fn from_code(code: &str) -> Self {
        if code.eq_ignore_ascii_case("zh") {
            Self::Zh
        } else {
            Self::En
        }
    }

    pub fn toggled(self) -> Self {
        match self {
            Self::Zh => Self::En,
            Self::En => Self::Zh,
        }
    }

    pub fn copy(self) -> &'static CopyText {
        match self {
            Self::Zh => &ZH,
            Self::En => &EN,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProgressPhaseKey {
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

impl ProgressPhaseKey {
    pub fn from_str(raw: &str) -> Self {
        match raw {
            "downloading" => Self::Downloading,
            "verifying" => Self::Verifying,
            "staging" => Self::Staging,
            "waitingForExit" => Self::WaitingForExit,
            "activating" => Self::Activating,
            "registeringShell" => Self::RegisteringShell,
            "completed" => Self::Completed,
            "failed" => Self::Failed,
            _ => Self::Preparing,
        }
    }
}

pub struct CopyText {
    pub lang_toggle: &'static str,
    pub back: &'static str,
    pub welcome_title: &'static str,
    pub welcome_subtitle: &'static str,
    pub one_click_install: &'static str,
    pub custom_install: &'static str,
    pub default_target_hint: &'static str,
    pub existing_target_prefix: &'static str,
    pub custom_title: &'static str,
    pub install_location: &'static str,
    pub browse: &'static str,
    pub install_scope: &'static str,
    pub scope_per_user: &'static str,
    pub scope_per_machine: &'static str,
    pub scope_admin_hint: &'static str,
    pub options_label: &'static str,
    pub create_desktop_shortcut: &'static str,
    pub create_start_menu_shortcut: &'static str,
    pub launch_after_install: &'static str,
    pub cancel: &'static str,
    pub start_install: &'static str,
    pub done: &'static str,
    pub close: &'static str,
    pub blocking_title: &'static str,
    pub blocking_desc: &'static str,
    pub retry: &'static str,
    pub force_close: &'static str,
    pub uninstall_title: &'static str,
    pub uninstall_subtitle: &'static str,
    pub uninstall_location_label: &'static str,
    pub remove_user_data_label: &'static str,
    pub keep_user_data_desc: &'static str,
    pub remove_user_data_warning_title: &'static str,
    pub remove_user_data_warning_desc: &'static str,
    pub confirm_uninstall: &'static str,
}

impl CopyText {
    pub fn progress_title(&self, locale: Locale, op: OperationKind) -> &'static str {
        match (locale, op) {
            (Locale::Zh, OperationKind::Install) => "正在安装 Cherry Studio",
            (Locale::Zh, OperationKind::Update) => "正在更新 Cherry Studio",
            (Locale::Zh, OperationKind::Migrate) => "正在升级 Cherry Studio",
            (Locale::Zh, OperationKind::Uninstall) => "正在卸载 Cherry Studio",
            (Locale::En, OperationKind::Install) => "Installing Cherry Studio",
            (Locale::En, OperationKind::Update) => "Updating Cherry Studio",
            (Locale::En, OperationKind::Migrate) => "Upgrading Cherry Studio",
            (Locale::En, OperationKind::Uninstall) => "Uninstalling Cherry Studio",
        }
    }

    pub fn progress_done_title(&self, locale: Locale, op: OperationKind) -> &'static str {
        match (locale, op) {
            (Locale::Zh, OperationKind::Install) => "安装完成",
            (Locale::Zh, OperationKind::Update) => "更新完成",
            (Locale::Zh, OperationKind::Migrate) => "升级完成",
            (Locale::Zh, OperationKind::Uninstall) => "卸载完成",
            (Locale::En, OperationKind::Install) => "Installation Complete",
            (Locale::En, OperationKind::Update) => "Update Complete",
            (Locale::En, OperationKind::Migrate) => "Upgrade Complete",
            (Locale::En, OperationKind::Uninstall) => "Uninstall Complete",
        }
    }

    pub fn progress_fail_title(&self, locale: Locale, op: OperationKind) -> &'static str {
        match (locale, op) {
            (Locale::Zh, OperationKind::Install) => "安装未能完成",
            (Locale::Zh, OperationKind::Update) => "更新未能完成",
            (Locale::Zh, OperationKind::Migrate) => "升级未能完成",
            (Locale::Zh, OperationKind::Uninstall) => "卸载未能完成",
            (Locale::En, OperationKind::Install) => "Installation Failed",
            (Locale::En, OperationKind::Update) => "Update Failed",
            (Locale::En, OperationKind::Migrate) => "Upgrade Failed",
            (Locale::En, OperationKind::Uninstall) => "Uninstall Failed",
        }
    }

    pub fn phase_label(&self, locale: Locale, phase: ProgressPhaseKey) -> &'static str {
        match (locale, phase) {
            (Locale::Zh, ProgressPhaseKey::Preparing) => "正在准备…",
            (Locale::Zh, ProgressPhaseKey::Downloading) => "正在获取文件…",
            (Locale::Zh, ProgressPhaseKey::Verifying) => "正在校验文件…",
            (Locale::Zh, ProgressPhaseKey::Staging) => "正在写入文件…",
            (Locale::Zh, ProgressPhaseKey::WaitingForExit) => "正在等待 Cherry Studio 关闭…",
            (Locale::Zh, ProgressPhaseKey::Activating) => "正在应用新版本…",
            (Locale::Zh, ProgressPhaseKey::RegisteringShell) => "正在完成系统配置…",
            (Locale::Zh, ProgressPhaseKey::Completed) => "已完成",
            (Locale::Zh, ProgressPhaseKey::Failed) => "操作未能完成",
            (Locale::En, ProgressPhaseKey::Preparing) => "Preparing…",
            (Locale::En, ProgressPhaseKey::Downloading) => "Downloading files…",
            (Locale::En, ProgressPhaseKey::Verifying) => "Verifying files…",
            (Locale::En, ProgressPhaseKey::Staging) => "Writing files…",
            (Locale::En, ProgressPhaseKey::WaitingForExit) => "Waiting for Cherry Studio to close…",
            (Locale::En, ProgressPhaseKey::Activating) => "Applying new version…",
            (Locale::En, ProgressPhaseKey::RegisteringShell) => "Finishing setup…",
            (Locale::En, ProgressPhaseKey::Completed) => "Complete",
            (Locale::En, ProgressPhaseKey::Failed) => "Operation failed",
        }
    }

    pub fn done_subtext(&self, locale: Locale, op: OperationKind) -> &'static str {
        match (locale, op) {
            (Locale::Zh, OperationKind::Install) => "即将启动 Cherry Studio…",
            (Locale::Zh, OperationKind::Update) => "即将重新打开 Cherry Studio…",
            (Locale::Zh, OperationKind::Migrate) => "升级已完成，窗口即将自动关闭",
            (Locale::Zh, OperationKind::Uninstall) => "Cherry Studio 已从您的电脑移除",
            (Locale::En, OperationKind::Install) => "Launching Cherry Studio…",
            (Locale::En, OperationKind::Update) => "Reopening Cherry Studio…",
            (Locale::En, OperationKind::Migrate) => "Upgrade complete — closing shortly…",
            (Locale::En, OperationKind::Uninstall) => "Cherry Studio has been removed from this PC.",
        }
    }
}

const ZH: CopyText = CopyText {
    lang_toggle: "EN",
    back: "返回",
    welcome_title: "欢迎安装 Cherry Studio",
    welcome_subtitle: "您的全能 AI 工作站",
    one_click_install: "立即安装",
    custom_install: "自定义安装",
    default_target_hint: "默认安装到当前用户目录，无需管理员权限",
    existing_target_prefix: "目标目录：",
    custom_title: "自定义安装",
    install_location: "安装目录",
    browse: "浏览...",
    install_scope: "安装范围",
    scope_per_user: "仅当前用户（推荐）",
    scope_per_machine: "所有用户 (Program Files)",
    scope_admin_hint: "安装到系统目录将请求管理员权限",
    options_label: "快捷方式与启动",
    create_desktop_shortcut: "创建桌面快捷方式",
    create_start_menu_shortcut: "创建开始菜单快捷方式",
    launch_after_install: "安装完成后立即启动 Cherry Studio",
    cancel: "取消",
    start_install: "开始安装",
    done: "完成",
    close: "关闭",
    blocking_title: "请先关闭以下占用进程",
    blocking_desc: "检测到以下进程正在占用安装目录中的文件，关闭后即可继续。",
    retry: "重试",
    force_close: "强制关闭并继续",
    uninstall_title: "卸载 Cherry Studio",
    uninstall_subtitle: "将移除应用程序、桌面与开始菜单快捷方式",
    uninstall_location_label: "安装目录",
    remove_user_data_label: "同时删除本地用户数据与聊天记录",
    keep_user_data_desc: "默认保留您的聊天记录、模型配置与知识库数据，重新安装后可继续使用。",
    remove_user_data_warning_title: "数据将被永久删除",
    remove_user_data_warning_desc: "勾选后将清除本地聊天记录、助手与设置，且无法恢复。",
    confirm_uninstall: "确认卸载",
};

const EN: CopyText = CopyText {
    lang_toggle: "中文",
    back: "Back",
    welcome_title: "Install Cherry Studio",
    welcome_subtitle: "Your All-in-One AI Workspace",
    one_click_install: "Install Now",
    custom_install: "Custom Install",
    default_target_hint: "Installs for your user account — no administrator prompt needed",
    existing_target_prefix: "Target: ",
    custom_title: "Custom Install",
    install_location: "Install Location",
    browse: "Browse...",
    install_scope: "Install Scope",
    scope_per_user: "Current User (Recommended)",
    scope_per_machine: "All Users (Program Files)",
    scope_admin_hint: "Installing for all users will request administrator privileges",
    options_label: "Shortcuts & Launch",
    create_desktop_shortcut: "Create Desktop shortcut",
    create_start_menu_shortcut: "Create Start Menu shortcut",
    launch_after_install: "Launch Cherry Studio after installation",
    cancel: "Cancel",
    start_install: "Install",
    done: "Done",
    close: "Close",
    blocking_title: "Close running processes to continue",
    blocking_desc: "The following processes are locking files in the install folder.",
    retry: "Retry",
    force_close: "Force Close & Continue",
    uninstall_title: "Uninstall Cherry Studio",
    uninstall_subtitle: "Removes the application, Desktop, and Start Menu shortcuts",
    uninstall_location_label: "Install Location",
    remove_user_data_label: "Also delete local user data and chat history",
    keep_user_data_desc: "Your chats, provider settings, and knowledge bases are preserved by default.",
    remove_user_data_warning_title: "Permanent data deletion",
    remove_user_data_warning_desc: "Checking this permanently deletes your local chats, assistants, and settings.",
    confirm_uninstall: "Uninstall",
};
