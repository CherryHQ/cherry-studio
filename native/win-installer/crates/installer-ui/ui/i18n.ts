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
  brandName: string
  brandTagline: string
  brandFooter: string
  langToggle: string
  setupTitle: string
  setupSubtitle: string
  installLocation: string
  browse: string
  installScope: string
  scopePerUser: string
  scopePerUserBadge: string
  scopePerMachine: string
  scopePerMachineBadge: string
  optionsLabel: string
  createDesktopShortcut: string
  createStartMenuShortcut: string
  launchAfterInstall: string
  cancel: string
  installNow: string
  progressTitle: Record<OperationKind, string>
  progressDoneTitle: Record<OperationKind, string>
  progressFailTitle: Record<OperationKind, string>
  phaseLabels: Record<ProgressPhaseKey, string>
  workingHint: string
  autoCloseHint: string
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
  brandName: 'Cherry Studio',
  brandTagline: '您的全能 AI 工作站',
  brandFooter: 'Cherry Studio · CherryHQ',
  langToggle: 'EN',
  setupTitle: '安装 Cherry Studio',
  setupSubtitle: '自定义安装目录与快捷方式，支持原生增量更新',
  installLocation: '安装目录',
  browse: '浏览...',
  installScope: '安装范围',
  scopePerUser: '仅当前用户（推荐）',
  scopePerUserBadge: '无需管理员权限',
  scopePerMachine: '所有用户 (Program Files)',
  scopePerMachineBadge: '需要管理员权限',
  optionsLabel: '快捷方式与启动选项',
  createDesktopShortcut: '创建桌面快捷方式',
  createStartMenuShortcut: '创建开始菜单快捷方式',
  launchAfterInstall: '安装完成后立即启动 Cherry Studio',
  cancel: '取消',
  installNow: '立即安装',
  progressTitle: {
    install: '正在安装 Cherry Studio',
    update: '正在更新 Cherry Studio',
    migrate: '正在升级 Cherry Studio',
    uninstall: '正在卸载 Cherry Studio'
  },
  progressDoneTitle: {
    install: 'Cherry Studio 安装完成',
    update: 'Cherry Studio 更新完成',
    migrate: 'Cherry Studio 升级完成',
    uninstall: 'Cherry Studio 卸载完成'
  },
  progressFailTitle: {
    install: '安装未能完成',
    update: '更新未能完成',
    migrate: '升级未能完成',
    uninstall: '卸载未能完成'
  },
  phaseLabels: {
    preparing: '正在准备安装环境...',
    downloading: '正在下载增量更新包...',
    verifying: '正在校验文件签名与完整性...',
    staging: '正在整理新版本文件...',
    waitingForExit: '正在等待 Cherry Studio 退出...',
    activating: '正在原子切换新版本...',
    registeringShell: '正在注册桌面与系统集成...',
    completed: '全部步骤已完成',
    failed: '执行过程中发生错误'
  },
  workingHint: '请稍候，完成后窗口将自动关闭...',
  autoCloseHint: '操作已完成，窗口即将自动关闭',
  done: '完成',
  close: '关闭',
  blockingTitle: '请先关闭以下占用进程',
  blockingDesc: '检测到以下进程正在占用安装目录中的文件，请关闭后重试。',
  retry: '重试',
  forceClose: '强制关闭并继续',
  uninstallTitle: '卸载 Cherry Studio',
  uninstallSubtitle: '将移除 Cherry Studio 应用程序、系统快捷方式与协议注册',
  uninstallLocationLabel: '安装位置',
  removeUserDataLabel: '同时删除本地用户数据与聊天记录',
  keepUserDataDesc: '默认保留您的聊天记录、模型配置与知识库数据，重新安装后可继续使用。',
  removeUserDataWarningTitle: '数据将被永久删除',
  removeUserDataWarningDesc: '勾选后将一并清除本地用户数据目录中的聊天记录、助手与设置，且无法恢复。',
  confirmUninstall: '确认卸载'
}

const EN: Copy = {
  brandName: 'Cherry Studio',
  brandTagline: 'Your All-in-One AI Workspace',
  brandFooter: 'Cherry Studio · CherryHQ',
  langToggle: '中文',
  setupTitle: 'Install Cherry Studio',
  setupSubtitle: 'Choose your install folder and shortcuts with fast incremental updates',
  installLocation: 'Install Location',
  browse: 'Browse...',
  installScope: 'Install Scope',
  scopePerUser: 'Current User (Recommended)',
  scopePerUserBadge: 'No UAC required',
  scopePerMachine: 'All Users (Program Files)',
  scopePerMachineBadge: 'Administrator required',
  optionsLabel: 'Shortcuts & Launch',
  createDesktopShortcut: 'Create Desktop shortcut',
  createStartMenuShortcut: 'Create Start Menu shortcut',
  launchAfterInstall: 'Launch Cherry Studio after installation',
  cancel: 'Cancel',
  installNow: 'Install Now',
  progressTitle: {
    install: 'Installing Cherry Studio',
    update: 'Updating Cherry Studio',
    migrate: 'Upgrading Cherry Studio',
    uninstall: 'Uninstalling Cherry Studio'
  },
  progressDoneTitle: {
    install: 'Cherry Studio Installed',
    update: 'Cherry Studio Updated',
    migrate: 'Cherry Studio Upgraded',
    uninstall: 'Cherry Studio Uninstalled'
  },
  progressFailTitle: {
    install: 'Installation Failed',
    update: 'Update Failed',
    migrate: 'Upgrade Failed',
    uninstall: 'Uninstall Failed'
  },
  phaseLabels: {
    preparing: 'Preparing environment...',
    downloading: 'Downloading incremental package...',
    verifying: 'Verifying signature and file integrity...',
    staging: 'Staging version files...',
    waitingForExit: 'Waiting for Cherry Studio to exit...',
    activating: 'Switching active version...',
    registeringShell: 'Updating shortcuts and Windows integration...',
    completed: 'All steps completed',
    failed: 'An error occurred'
  },
  workingHint: 'Please wait — this window will close automatically when finished.',
  autoCloseHint: 'Completed successfully. Closing shortly...',
  done: 'Done',
  close: 'Close',
  blockingTitle: 'Close running processes to continue',
  blockingDesc: 'The following processes are locking files in the install directory.',
  retry: 'Retry',
  forceClose: 'Force Close & Continue',
  uninstallTitle: 'Uninstall Cherry Studio',
  uninstallSubtitle: 'Removes the Cherry Studio application, shortcuts, and protocol handlers',
  uninstallLocationLabel: 'Installation folder',
  removeUserDataLabel: 'Also delete local user data and chat history',
  keepUserDataDesc: 'Your chats, provider settings, and knowledge bases are preserved by default for future installs.',
  removeUserDataWarningTitle: 'Permanent data deletion',
  removeUserDataWarningDesc:
    'Checking this permanently deletes your local Cherry Studio chats, assistants, and settings.',
  confirmUninstall: 'Uninstall'
}

export function getCopy(locale: Locale): Copy {
  return locale === 'zh' ? ZH : EN
}
