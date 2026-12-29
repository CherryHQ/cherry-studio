export type Locale = 'zh' | 'en'
export type OperationKind = 'install' | 'update' | 'migrate' | 'uninstall'
export type ProgressPhaseKey =
  | 'preparing'
  | 'downloading'
  | 'verifying'
  | 'staging'
  | 'waitingForExit'
  | 'activating'
  | 'registeringShell'
  | 'completed'
  | 'failed'

export interface Copy {
  langToggle: string
  back: string
  welcomeTitle: string
  welcomeSubtitle: string
  oneClickInstall: string
  customInstall: string
  defaultTargetHint: string
  customTitle: string
  installLocation: string
  browse: string
  installScope: string
  scopePerUser: string
  scopePerMachine: string
  scopeAdminHint: string
  optionsLabel: string
  createDesktopShortcut: string
  createStartMenuShortcut: string
  launchAfterInstall: string
  cancel: string
  startInstall: string
  progressTitle: Record<OperationKind, string>
  progressDoneTitle: Record<OperationKind, string>
  progressFailTitle: Record<OperationKind, string>
  phaseLabels: Record<ProgressPhaseKey, string>
  doneSubtext: Record<OperationKind, string>
  done: string
  close: string
  blockingTitle: string
  blockingDesc: string
  retry: string
  forceClose: string
  uninstallTitle: string
  uninstallSubtitle: string
  uninstallLocationLabel: string
  removeUserDataLabel: string
  keepUserDataDesc: string
  removeUserDataWarningTitle: string
  removeUserDataWarningDesc: string
  confirmUninstall: string
}

const ZH: Copy = {
  langToggle: 'EN',
  back: '返回',
  welcomeTitle: '欢迎安装 Cherry Studio',
  welcomeSubtitle: '您的全能 AI 工作站',
  oneClickInstall: '立即安装',
  customInstall: '自定义安装',
  defaultTargetHint: '默认安装到当前用户目录，无需管理员权限',
  customTitle: '自定义安装',
  installLocation: '安装目录',
  browse: '浏览...',
  installScope: '安装范围',
  scopePerUser: '仅当前用户（推荐）',
  scopePerMachine: '所有用户 (Program Files)',
  scopeAdminHint: '安装到系统目录将请求管理员权限',
  optionsLabel: '快捷方式与启动',
  createDesktopShortcut: '创建桌面快捷方式',
  createStartMenuShortcut: '创建开始菜单快捷方式',
  launchAfterInstall: '安装完成后立即启动 Cherry Studio',
  cancel: '取消',
  startInstall: '开始安装',
  progressTitle: {
    install: '正在安装 Cherry Studio',
    update: '正在更新 Cherry Studio',
    migrate: '正在升级 Cherry Studio',
    uninstall: '正在卸载 Cherry Studio'
  },
  progressDoneTitle: {
    install: '安装完成',
    update: '更新完成',
    migrate: '升级完成',
    uninstall: '卸载完成'
  },
  progressFailTitle: {
    install: '安装未能完成',
    update: '更新未能完成',
    migrate: '升级未能完成',
    uninstall: '卸载未能完成'
  },
  phaseLabels: {
    preparing: '正在准备…',
    downloading: '正在获取文件…',
    verifying: '正在校验文件…',
    staging: '正在写入文件…',
    waitingForExit: '正在等待 Cherry Studio 关闭…',
    activating: '正在应用新版本…',
    registeringShell: '正在完成系统配置…',
    completed: '已完成',
    failed: '操作未能完成'
  },
  doneSubtext: {
    install: '即将启动 Cherry Studio…',
    update: '即将重新打开 Cherry Studio…',
    migrate: '升级已完成，窗口即将自动关闭',
    uninstall: 'Cherry Studio 已从您的电脑移除'
  },
  done: '完成',
  close: '关闭',
  blockingTitle: '请先关闭以下占用进程',
  blockingDesc: '检测到以下进程正在占用安装目录中的文件，关闭后即可继续。',
  retry: '重试',
  forceClose: '强制关闭并继续',
  uninstallTitle: '卸载 Cherry Studio',
  uninstallSubtitle: '将移除应用程序、桌面与开始菜单快捷方式',
  uninstallLocationLabel: '安装目录',
  removeUserDataLabel: '同时删除本地用户数据与聊天记录',
  keepUserDataDesc: '默认保留您的聊天记录、模型配置与知识库数据，重新安装后可继续使用。',
  removeUserDataWarningTitle: '数据将被永久删除',
  removeUserDataWarningDesc: '勾选后将清除本地聊天记录、助手与设置，且无法恢复。',
  confirmUninstall: '确认卸载'
}

const EN: Copy = {
  langToggle: '中文',
  back: 'Back',
  welcomeTitle: 'Install Cherry Studio',
  welcomeSubtitle: 'Your All-in-One AI Workspace',
  oneClickInstall: 'Install Now',
  customInstall: 'Custom Install',
  defaultTargetHint: 'Installs for your user account — no administrator prompt needed',
  customTitle: 'Custom Install',
  installLocation: 'Install Location',
  browse: 'Browse...',
  installScope: 'Install Scope',
  scopePerUser: 'Current User (Recommended)',
  scopePerMachine: 'All Users (Program Files)',
  scopeAdminHint: 'Installing for all users will request administrator privileges',
  optionsLabel: 'Shortcuts & Launch',
  createDesktopShortcut: 'Create Desktop shortcut',
  createStartMenuShortcut: 'Create Start Menu shortcut',
  launchAfterInstall: 'Launch Cherry Studio after installation',
  cancel: 'Cancel',
  startInstall: 'Install',
  progressTitle: {
    install: 'Installing Cherry Studio',
    update: 'Updating Cherry Studio',
    migrate: 'Upgrading Cherry Studio',
    uninstall: 'Uninstalling Cherry Studio'
  },
  progressDoneTitle: {
    install: 'Installation Complete',
    update: 'Update Complete',
    migrate: 'Upgrade Complete',
    uninstall: 'Uninstall Complete'
  },
  progressFailTitle: {
    install: 'Installation Failed',
    update: 'Update Failed',
    migrate: 'Upgrade Failed',
    uninstall: 'Uninstall Failed'
  },
  phaseLabels: {
    preparing: 'Preparing…',
    downloading: 'Downloading files…',
    verifying: 'Verifying files…',
    staging: 'Writing files…',
    waitingForExit: 'Waiting for Cherry Studio to close…',
    activating: 'Applying new version…',
    registeringShell: 'Finishing setup…',
    completed: 'Complete',
    failed: 'Operation failed'
  },
  doneSubtext: {
    install: 'Launching Cherry Studio…',
    update: 'Reopening Cherry Studio…',
    migrate: 'Upgrade complete — closing shortly…',
    uninstall: 'Cherry Studio has been removed from this PC.'
  },
  done: 'Done',
  close: 'Close',
  blockingTitle: 'Close running processes to continue',
  blockingDesc: 'The following processes are locking files in the install folder.',
  retry: 'Retry',
  forceClose: 'Force Close & Continue',
  uninstallTitle: 'Uninstall Cherry Studio',
  uninstallSubtitle: 'Removes the application, Desktop, and Start Menu shortcuts',
  uninstallLocationLabel: 'Install Location',
  removeUserDataLabel: 'Also delete local user data and chat history',
  keepUserDataDesc: 'Your chats, provider settings, and knowledge bases are preserved by default.',
  removeUserDataWarningTitle: 'Permanent data deletion',
  removeUserDataWarningDesc: 'Checking this permanently deletes your local chats, assistants, and settings.',
  confirmUninstall: 'Uninstall'
}

export function getCopy(locale: Locale): Copy {
  return locale === 'zh' ? ZH : EN
}
