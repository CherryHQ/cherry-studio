# Agent Note: 面向 Cherry Studio 与 Browser Use 的原生 Electron 浏览器 API 架构

Status: proposed

[English](2026-12-07-native-browser-apis-and-browser-use.md) | 中文

## Problem

Cherry Studio 需要为人工浏览与 Browser Use 智能体提供一等公民级的浏览器能力，涵盖站点安全状态、浏览历史、密码管理器与自动填充、Chrome 扩展以及受控文件下载。`electron-browser-shell` 与 `electron-chrome-extensions` 这类用户态垫片仅在未改动的 Electron 之上用 JavaScript 模拟部分 `chrome.*` 接口，在浏览器核心能力上存在结构性缺口：

- **缺少站点安全状态与导航前拦截门禁**：Electron 已链接 `//components/security_state/content`，但未向 JS 暴露 `VisibleSecurityState`、证书错误明细、混合内容标志，也未提供异步 `NavigationThrottle` 钩子以在导航提交前拦截恶意站点。
- **用户态历史记录脆弱**：`src/main/features/browser/trackBrowserHistory.ts` 通过拼接 `WebContents` 事件写入 SQLite（`src/main/data/services/BrowserHistoryService.ts`），难以正确合并重定向链，缺少 Omnibox Frecency 排序补全，无法驱动 Blink `:visited` 样式传播，也无法服务 `chrome.history`。
- **缺少密码管理器与零明文智能体填充能力**：Electron 的 `AutofillAgent` 目前仅实现 `<datalist>` 提示，不支持 SPA、两步登录、Shadow DOM 与跨域 iframe 表单，也使 Browser Use 无法在不把明文凭据暴露给 LLM 上下文或页面 JS 的前提下完成登录。
- **Chrome 扩展引擎残缺**：`shell/browser/extensions/api/extension_action/extension_action_api.cc` 全为桩实现，关键 MV3 API（`declarativeNetRequest`、`scripting`、`webNavigation`、`cookies`、`alarms`、`offscreen`、`sidePanel`、`contextMenus`）缺失或未桥接，且 `persist:agent-browser` 下的 `<webview>` guest 被 `ExtensionTabUtil` 排除在外。
- **下载流程失控**：`GuestSession`（`src/main/features/browser/session/GuestSession.ts`）监听 `will-download` 却未设置 `savePath`，导致 `ElectronDownloadManagerDelegate` 弹出阻塞式原生保存对话框；而原生 `webContents.downloadURL()` 返回 `void`，缺少请求关联、大小上限、危险分级与 Browser Use 风险管控。
- **跨仓库 TypeScript API 漂移风险**：若 Electron Fork 与 Cherry Studio 之间缺乏单一事实源与编译期约束，C++ 绑定、`electron.d.ts` 与 Cherry Studio IPC/MCP Zod schema 会静默分叉。

本文档是设计提案，并非已交付能力的说明。本文与[会话归属的浏览器多标签页](../feature/2026-11-14-session-browser-tabs.md)互补：后者拥有会话内标签页拓扑、侧栏展示与 guest 绑定生命周期，本文拥有 Electron Fork 原生浏览器底座（通过 `electron-builder.yml` 的 `electronDownload` 与 `scripts/install-electron.mjs` 分发 `CherryHQ/electron` 自定义构建，如 `v45.8.2-cherry.1`）、各子系统安全边界、Browser Use 集成及 TypeScript 防漂移契约。`v45.8.2-cherry.1` 发布包包含 6 平台归档、Node 头文件与 `SHASUMS256.txt`；在 Fork 发布归档内随包附带生成的 `electron.d.ts` / `electron-api.json` 作为 Fork CI 后续改进项跟踪，Cherry Studio 侧通过 `process.versions['cherry-browser-api']` 运行时版本校验与 `src/main/features/browser/native/` 中的编译期 `AssertExact` 断言确保类型一致。

## Proposal

在 Electron Fork 中通过薄 C++ Client/Delegate 适配层直接接入 Chromium `//components/*` 与 `//extensions/*` 原生组件，同时将 UI 渲染、策略审批、分区隔离与 Browser Use 编排保留在 Cherry Studio 主进程与渲染进程。

### 1. 分层架构与分区隔离

```text
+-----------------------------------------------------------------------------+
|                    Cherry Studio Renderer (React / UI)                      |
| Security lock & cert | Omnibox & history | Autofill & save | Extensions/DL  |
+--------------------------------------+--------------------------------------+
                                       | IpcApi (src/shared/ipc/schemas/browser.ts)
+--------------------------------------v--------------------------------------+
|          Cherry Studio Main (src/main/features/browser/native/)             |
|   BrowserSessionService  |  Security/Download/Cred Policy  | ExtensionHost  |
|   BrowserPageController / MCP Tools / AgentDownloadPolicy.ts                |
+--------------------------------------+--------------------------------------+
                                       | Electron Fork API (electron.d.ts)
+--------------------------------------v--------------------------------------+
|             Electron Fork (shell/browser/{security,history,passwords,extensions,api}/) |
| webContents.getSecurityState() | session.history  | session.passwords       |
| webContents.download()         | session.downloads| session.extensions      |
| session.setNavigationSafetyHandler / session.setDownloadPolicyHandler       |
+--------------------------------------+--------------------------------------+
                                       | Direct GN Link
+--------------------------------------v--------------------------------------+
|                 Chromium Native Components & Extensions                     |
| //components/security_state/content | //components/history + visitedlink    |
| //components/autofill + password_manager + os_crypt/async                   |
| //extensions/browser (MV3) | //content/public/browser (Download / Throttle) |
+-----------------------------------------------------------------------------+
```

跨进程职责边界保持严格清晰：

| 层级 | 拥有 | 不得拥有 |
|---|---|---|
| Chromium 组件层 | 表单启发式识别、重定向合并、`:visited`、TLS 安全等级、MV3 沙箱、`os_crypt` | 产品 UI、会话状态或智能体工具策略 |
| Electron Fork（`shell/browser/{security,history,passwords,extensions,api}/`） | 薄 `Client`/`Delegate` 适配层、`gin::Converter<T>`、强类型 V8 绑定、`docs/api` 定义 | Chrome Views UI、Cherry Studio SQLite 表或 LLM 审批规则 |
| Cherry Studio `native/`（`src/main/features/browser/native/`） | 防腐适配层、能力与版本探测、分区启用、Zod schema 对齐 | C++ 内部实现或重复的浏览器引擎逻辑 |
| Cherry Studio 策略与 MCP 层 | 分区门禁、ToolApproval、沙箱下载路径、零明文凭据防线 | 将不可信网页内容混入特权提示词 |

所有浏览器增强子系统共同遵守三条全局不变量：

1. **按分区严格启用**：增强安全拦截、历史、密码/自动填充、扩展与自动化下载能力**仅**对 `src/shared/utils/webviewSecurity.ts` 中定义的 `WebviewSecurityProfile.AgentBrowser`（`persist:agent-browser`）启用，**严禁**对 `persist:webview`（MiniApp）、`agent-dev-preview` 与 `agent-html-artifact` 生效。
2. **`<webview>` 兼容与 `WebContentsView` 演进**：短期内 Cherry Studio 显式将 `persist:agent-browser` 下的 `<webview>` guest 注册到 Electron 标签页注册表，Electron 利用宿主偏移完成自动填充弹窗坐标换算；长期将浏览器宿主从 `<webview>` 迁移至 `WebContentsView`，同时保持 `native/` 门面契约不变。
3. **LLM 零信任边界**：页面文本、标题、URL 与下载文件名均属不可信数据；凭据明文严禁进入 LLM 上下文、MCP 工具返回值或追踪日志。

### 2. 子系统 1：网站安全状态与导航安全拦截

Electron 链接 `//components/security_state/content` 暴露可见安全状态，并扩展异步导航安全节流钩子：

```ts
export type SecurityLevel = 'none' | 'secure' | 'warning' | 'dangerous'

export type CertStatusFlag =
  | 'common-name-invalid'
  | 'date-invalid'
  | 'authority-invalid'
  | 'revoked'
  | 'weak-signature'
  | 'weak-key'
  | 'pinned-key-missing'
  | 'unknown'

export type MaliciousContentStatus = 'none' | 'malware' | 'phishing' | 'unwanted' | 'billing'

export interface SecurityState {
  level: SecurityLevel
  schemeIsCryptographic: boolean
  certStatus: CertStatusFlag[]
  displayedMixedContent: boolean
  ranMixedContent: boolean
  maliciousContentStatus: MaliciousContentStatus
  certificate?: Electron.Certificate
}

export interface NavigationSafetyDetails {
  url: string
  redirectChain: string[]
  webContentsId: number
  isMainFrame: boolean
  initiatorOrigin?: string
}

export interface NavigationSafetyDecision {
  action: 'allow' | 'block' | 'warn'
  threatType?: Exclude<MaliciousContentStatus, 'none'>
}
```

Electron 通过复写 `WebContentsObserver::DidChangeVisibleSecurityState()` 暴露 `webContents.getSecurityState(): SecurityState` 与 `security-state-changed` 事件，并在 `ElectronNavigationThrottle` 中通过 `NavigationThrottle::DEFER` 支持 `session.setNavigationSafetyHandler(handler)`。

Cherry Studio 在浏览器地址栏渲染安全锁/警告/危险标识与证书弹窗，并按需将 Safe Browsing Lookup API 或企业/本地规则列表接入 `setNavigationSafetyHandler`。`BrowserPageController`（`src/main/features/browser/mcp/BrowserPageController.ts`）在 `open` 与 `snapshot` 返回中附带 `securityLevel`，并在 `level === 'dangerous'` 时阻断或强制审批写入操作、凭据填充与文件下载。

### 3. 子系统 2：原生浏览历史与已访问链接

Electron 为启用的 `ElectronBrowserContext` 链接 `//components/history/core/browser`、`//components/history/content/browser` 与 `//components/visitedlink/{browser,renderer}`，暴露 `session.history` 并为 `did-navigate` 补齐 `transitionType`、`redirectChain` 与 `httpStatusCode`：

```ts
export interface HistoryItem {
  id: string
  url: string
  title: string
  lastVisitTime: number
  visitCount: number
  typedCount: number
}

export interface HistoryVisit {
  visitId: string
  visitTime: number
  transition: string
  referringVisitId?: string
}

export interface SessionHistory {
  enable(options?: { recordWebviews?: boolean }): void
  query(options: { text?: string; startTime?: number; endTime?: number; maxResults?: number }): Promise<HistoryItem[]>
  autocomplete(prefix: string, maxResults?: number): Promise<HistoryItem[]>
  getVisits(url: string): Promise<HistoryVisit[]>
  addUrl(entry: {
    url: string
    title?: string
    visitTime?: number
    transition?: 'link' | 'typed' | 'imported'
  }): Promise<void>
  deleteUrl(url: string): Promise<void>
  deleteRange(startTime: number, endTime: number): Promise<void>
  deleteAll(): Promise<void>
  on(event: 'visited', listener: (event: Electron.Event, item: HistoryItem) => void): this
  on(event: 'visit-removed', listener: (event: Electron.Event, info: { allHistory: boolean; urls: string[] }) => void): this
}
```

`session.history.addUrl()` 会等待 `HistoryBackend` 数据库线程任务完成（在历史数据库不可用时 reject），提供任务级写入确认。`deleteUrl(url)` 调用 Chromium `DeleteURLs`，按 URL 维度删除该 URL 下的全部访问记录（与 Chromium 按 URL 分组的 `URLRow` 历史模型一致；启用原生历史时 URL 分组删除有意替代旧 SQLite 的单条记录删除，且 Cherry Studio 会同步清除 SQLite 中的匹配 URL 行以防后续降级运行复活已删记录）；按时间范围清理则使用 `deleteRange(startTime, endTime)`。Cherry Studio 将 `BrowserHistoryService` 读写切换至 `agentBrowserSession.history`，对 SQLite `browser_visit` 执行分页全表扫描并与原生访问记录做精确毫秒多重度比对，通过 `BrowserHistoryService` 拥有的 SQLite `app_state` 键 `browserHistory:nativeMigration`（`{ migrated: boolean }`）记录迁移状态：仅在完成一次零新增的二次确认扫描后才写入 `{ migrated: true }`，并在 `DbService.withWriteTx()` 事务内随 SQLite `record()`、`importVisits()` 与 `clear()` 原子更新 `{ migrated: false }`，避免依赖可丢弃且异步落盘的 `CacheService`。`clear()` 与 `deleteVisitById()` 在删除原生和 SQLite 历史前必须使进行中的后台回填失效并等待其退出，以防缓冲记录在删除后重新写入。原生历史激活时停用 `trackBrowserHistory.ts`。`chrome.history` 共享同一份 `HistoryService`，地址栏直接使用原生 Frecency `autocomplete()`，Browser Use 按隐私配置提供只读 `history_search` 工具。

### 4. 子系统 3：密码管理器、自动填充与 Browser Use 零明文登录

Electron 在现有 `//components/os_crypt/async/browser`（通过 OS Keychain / DPAPI / Secret Service 加密 `LoginDatabase`）之上链接 `//components/autofill` 与 `//components/password_manager`，由薄适配类 `ElectronPasswordManagerClient` 与 `ElectronAutofillClient` 将所有提示和候选列表转发给 JS，不引入 `//chrome/browser/ui`：

```ts
export interface CredentialSummary {
  id: string
  origin: string
  username: string
  displayName?: string
  createdAt: number
  lastUsedAt?: number
  blockedByUser: boolean
}

export interface CredentialSecret extends CredentialSummary {
  password: string
}

export interface SessionPasswords {
  enable(): void
  listSummaries(filter?: { origin?: string }): Promise<CredentialSummary[]>
  getSecret(id: string): Promise<CredentialSecret | null>
  save(entry: { origin: string; username: string; password: string }): Promise<CredentialSummary>
  remove(id: string): Promise<void>
  importEntries(entries: Array<{ origin: string; username: string; password: string }>): Promise<{
    imported: number
    skipped: number
  }>
  generatePassword(length?: number): string
}

export interface PasswordSavePrompt {
  promptId: string
  origin: string
  username: string
  isUpdate: boolean
  accept(): void
  reject(): void
  neverForSite(): void
}

export interface AutofillSuggestionRequest {
  requestId: string
  frameId: number
  processId?: number
  origin: string
  bounds: Electron.Rectangle
  kind: 'password' | 'username'
  items: Array<{ id: string; label: string; sublabel?: string; credentialId?: string }>
  select(itemId: string): void
  dismiss(): void
}

export interface FillCredentialResult {
  filled: boolean
  reason?: 'origin_mismatch' | 'insecure_context' | 'no_login_form' | 'not_found'
}
```

`webContents.fillSavedCredential({ credentialId, frameId, submit })` 在 C++ 层强制校验精确 origin 与安全上下文后，再驱动 Blink `PasswordAutofillAgent` 直接回填登录表单。Cherry Studio 为用户提供保存/填充浮层、需系统鉴权的明文查看与设置管理，并扩展 `src/main/features/browser/import/importBrowserData.ts` 导入外部浏览器密码。Browser Use 暴露两个 MCP 工具：`list_saved_credentials(tabId)`（仅摘要）与 `fill_credential(tabId, credentialId)`（强制人工 ToolApproval 且要求 `securityState.level === 'secure'`）。

### 5. 子系统 4：原生 Chrome 扩展与宿主委托

Electron 将 Chrome 扩展 API 划分为两层：

- **Tier A（纯 C++ 原生 Chromium MV3）**：`runtime`、`storage`（`local`/`sync`/`session`）、`alarms`、`declarativeNetRequest`、`webRequest`、`webNavigation`、`cookies`、`offscreen`、`i18n`、`scripting`（复用 `ScriptExecutor`）、`history`（直连子系统 2）与 `downloads`（直连子系统 5）。
- **Tier B（C++ schema/权限校验 + 宿主委托）**：`tabs`、`windows`、`action`/`browserAction`（替换 `shell/browser/extensions/api/extension_action/extension_action_api.cc` 桩实现）、`contextMenus`、`sidePanel`、`commands` 与 `notifications`。

```ts
export interface ExtensionActionState {
  title: string
  badgeText: string
  badgeBgColor: string
  enabled: boolean
  popupUrl?: string
  iconDataUrl?: string
}

export interface ExtensionTabMeta {
  windowId: number
  index: number
  active: boolean
}

export interface ExtensionBrowserDelegate {
  // v1 scope delivered with CherryHQ/electron#1: action updates, tab create/close/activate, and action popups.
  // Phase 3.1 follow-ups (not yet in pinned fork): listWindows, updateTab, onContextMenusChanged, onSidePanelChanged.
  createTab?(options: { url?: string; windowId?: number; active: boolean }): Promise<number> | number
  closeTab?(tabId: number): Promise<boolean> | boolean
  activateTab?(tabId: number): Promise<boolean> | boolean
  onActionUpdated?(extensionId: string, tabId: number | null, state: ExtensionActionState): void
}

export interface SessionExtensionsAdditions {
  installCrx(crxPath: string): Promise<Electron.Extension>
  setExtensionEnabled(extensionId: string, enabled: boolean): Promise<void>
  isExtensionEnabled(extensionId: string): boolean
  getPermissions(extensionId: string): { apis: string[]; hosts: string[] }
  setBrowserDelegate(delegate: ExtensionBrowserDelegate | null): void
  registerTab(webContents: Electron.WebContents, meta: ExtensionTabMeta): void
  unregisterTab(webContents: Electron.WebContents): void
  getActionState(extensionId: string, tabId?: number): ExtensionActionState | null
  triggerAction(extensionId: string, tabId: number): Promise<{ popupUrl?: string }>
}
```

`ElectronExtensionTabUtil`（`shell/browser/extensions/electron_extension_tab_util.h`）与 Content Script 注入策略接入按分区注册的标签页表，使 `persist:agent-browser` 下的 `<webview>` 或 `WebContentsView` 作为原生标签页参与扩展运行，同时对其余分区保持不可见。Cherry Studio `BrowserSessionService` 实现委托接口、渲染工具栏扩展图标与弹窗容器，并提供面向敏感智能体任务的扩展纯净模式开关。

### 6. 子系统 5：受控下载管理与智能体资源下载

Electron 改造 `ElectronDownloadManagerDelegate`（`shell/browser/electron_download_manager_delegate.cc`），在 `DetermineDownloadTarget` 阶段支持异步策略钩子，通过 `DownloadUrlParameters::set_callback` 实现可关联追踪的 `webContents.download()`，补齐 `DownloadItem` 安全访问器，并暴露 `session.downloads`：

```ts
export type DownloadPolicyDecision =
  | { action: 'allow'; savePath?: string; maxBytes?: number }
  | { action: 'prompt'; defaultPath?: string; maxBytes?: number }
  | { action: 'cancel'; reason?: string }

export interface DownloadPolicyDetails {
  guid: string
  url: string
  urlChain: string[]
  suggestedFilename: string
  mimeType: string
  totalBytes: number
  webContentsId?: number
  dangerType: string
  insecureStatus: string
}

export interface WebContentsDownloadOptions {
  url: string
  headers?: Record<string, string>
  savePath?: string
  prompt?: boolean
  maxBytes?: number
}

export interface SessionDownloads {
  getAll(): Electron.DownloadItem[]
  getByGuid(guid: string): Electron.DownloadItem | null
}
```

`DownloadItem` 补充暴露 `getGuid()`、`getDangerType()`、`getInsecureDownloadStatus()`、`getHash()`、`getOriginalUrl()` 与 `getTargetDisposition()`。

Cherry Studio 将活跃 `GuestSession` 内的被动点击下载与显式 MCP 工具（在 `src/main/ai/mcp/browserToolDefinitions.ts` 新增 `download`、`list_downloads`、`cancel_download`）统一纳入由 `src/main/features/browser/download/AgentDownloadPolicy.ts` 拥有的三级智能体下载策略（由 `BrowserDownloadManager` 执行，并经 `BrowserSessionService` 完成用户审批）：

| 分级 | 适用条件 | 执行策略 |
|---|---|---|
| 自动放行 | `securityState.level !== 'dangerous'`、`https:`/`blob:`/`data:`、与当前标签页同源、文档/数据/图片白名单（`.pdf`、`.csv`、`.json`、`.txt`、`.md`、`.xlsx`、`.docx`、`.png`、`.jpg`、`.webp`）、`<= 50MB` 且未超会话配额 | 直接保存至经过文件名清洗的会话专属下载目录，不弹系统保存框，返回 `{ downloadId, savedPath, filename, mimeType, bytes, sha256, state }` |
| 强制审批 | 压缩包或未知二进制、超大文件、`http:` 明文下载或跨站下载（防网页 Prompt Injection 借 Cookie 窃取第三方附件） | 在 `DetermineDownloadTarget` 阶段挂起并弹出 ToolApproval 展示来源页、目标 URL、MIME 与体积，拒绝则取消 |
| 默认阻断 | 可执行文件/脚本/安装包（`.dmg`、`.pkg`、`.app`、`.exe`、`.msi`、`.sh`、`.command`、`.bat`、`.ps1`、`.crx`）、`file:` / 回环 / 内网保留地址（防 SSRF）或 Chromium `dangerType` 异常项 | 在 Electron v1 能力边界内落实两道 SSRF 与载荷门禁：（1）对显式 `download` 调用与已追踪下载的每一跳重定向（`webRequest.onBeforeRequest`）在建连前执行 URL/DNS 校验（`validateDownloadUrlPreRequest` 调用 `resolveRemoteFetchUrl` 并启用混合私网地址拒绝，只要 DNS 应答集合包含任意本地/私网/被阻断 IP 即直接拒绝，因为 Chromium 按主机名建连且不固定 IP）；（2）对被动触发且仅在响应头携带 `Content-Disposition: attachment` 的下载，在 `webRequest.onHeadersReceived` 及 `DetermineDownloadTarget` 落盘前结合完整 `urlChain` 与终址校验阻断持久化。由于 `AgentBrowser` 允许正常访问 localhost/LAN 页面且 Electron 未暴露 Chromium `NetworkContext` 套接字级建连节流，被动页面导航及预检后 DNS 重绑定的套接字级首包前拦截明确列为 v1 范围之外；已审批文件保留系统隔离属性且永不自动执行 |

智能体工具参数严禁传入自定义落盘路径；目录拼接、针对内存占用集合与磁盘已有文件（含 `*.crdownload`）的无冲突命名，以及文件名清洗（去除 `../`、控制字符、冲突编号）全部由主进程强制接管。

### 7. 子系统 6：按分区隔离的站点权限管理

站点权限（`geolocation`、`notifications`、`media`、`clipboard-read`、`midi` 等）由 `BrowserPermissionManager` 统一管理，严格遵守人工授权、有限持久化与分区隔离边界：

- **授权主体**：仅允许人工用户通过 Cherry Studio UI（`WebviewPermissionPrompt` 与 `WebviewSiteInfo`）授予、切换或撤销站点权限；网页脚本与智能体 MCP 工具一律无权修改授权状态。
- **生命周期**：针对源站点的 `allow`/`block` 决策跨重启保存于可丢弃的 `MainPersistCache`（`browser.site_permissions`，有界 256 个 origin LRU），直至按 origin 重置、通过清除站点数据清空、写入第 257 个 origin 触发 LRU 淘汰，或缓存被重置（此后将重新弹窗询问）。关闭提示、等待超时、主帧导航或销毁 guest 仅拒绝当前单次请求，不写入持久化记录。
- **分区隔离**：权限严格按 `http:`/`https:` origin 隔离，**仅**对 `persist:agent-browser`（`WebviewSecurityProfile.AgentBrowser`）启用；会话级处理器与主进程权限 IPC 路由均须拦截非 `AgentBrowser` 分区（`persist:webview`、`agent-dev-preview`、`agent-html-artifact`），防止预览标签页读取或改写浏览器的站点授权。

### 8. 防止跨仓库 TypeScript API 漂移（五道防线）

通过五项工程化门禁消除 C++、`electron.d.ts` 与 Cherry Studio 之间的静默分叉：

1. **单一类型事实源**：Electron 新增 API 全部按规范写入 `docs/api/*.md` 与 `docs/api/structures/*.md`，在 Electron 仓库由原生流水线 `npm run create-typescript-definitions` 生成 `electron-api.json` 与 `electron.d.ts`（将其随 Fork 发布归档如 `v45.8.2-cherry.1` 打包作为 Fork CI 后续事项；Cherry Studio 通过运行时版本握手与本地/SDK 定义对照的 `AssertExact` 保证一致）。Cherry Studio **严禁**手写 `declare module 'electron'` 补丁类型或使用 `as any` 绕过检查。
2. **C++ 结构体与 `spec/` 契约测试**：Electron C++ 绑定统一通过 `shell/common/gin_converters/browser_apis_converter.{h,cc}` 中的强类型 struct 与 `gin::Converter<T>` 序列化；Electron `spec/` 基于 `electron-api.json` 对真实二进制做接口反射检查与运行时 payload 形状校验。
3. **运行时契约版本与破坏性变更门禁**：Electron 暴露 `process.versions['cherry-browser-api']`；Cherry Studio 启动时校验最低兼容版本；Electron CI 自动比对 `electron-api.json` 与基准分支，未升级主版本号的破坏性变更直接拦截。
4. **跨仓库秒级 TypeScript 冒烟校验**：修改 `docs/api/` 或 `shell/browser/` 浏览器 API 模块的 Electron PR 在跑完 `create-typescript-definitions` 后（无需等待 C++ 全量编译），直接将生成的 `electron.d.ts` 注入 Cherry Studio 运行 `tsc --noEmit`。
5. **单一防腐层与编译期 Zod 对齐**：Cherry Studio 全仓仅通过 `src/main/features/browser/native/` 调用 Fork 扩展 API，并用双向编译期断言（`AssertExact`）将 `Electron.*` 载荷类型及事件监听签名（含前置 `Electron.Event` 参数）锁定到 `src/shared/ipc/schemas/browser.ts` 与 `src/main/ai/mcp/browserToolDefinitions.ts` 中的真实 Zod schema：

```ts
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type _CheckSecurityLevel = AssertExact<NativeSecurityLevel, z.infer<typeof BrowserSecurityLevelSchema>>
```

### 9. 分阶段实施路线

1. **Phase 1 — 安全状态、受控下载与防漂移流水线**：交付 `getSecurityState`、`setNavigationSafetyHandler`、`webContents.download()`、`setDownloadPolicyHandler`、`session.downloads`、运行时契约版本号以及 Cherry Studio `native/` 防腐层与三级下载策略。
2. **Phase 2 — 原生历史与已访问链接**：接入 `//components/history` 与 `//components/visitedlink`，暴露 `session.history`，迁移 `BrowserHistoryService` 并移除 `trackBrowserHistory.ts`。
3. **Phase 3 — 原生 MV3 扩展底座**：启用 Tier A 原生 C++ 扩展 API，实现 v1 `ExtensionBrowserDelegate`（`onActionUpdated`、`createTab`、`closeTab`、`activateTab`）与 `<webview>` 标签页注册表，替换 `extension_action_api.cc` 桩代码，并将 `windows`/`contextMenus`/`sidePanel` 宿主委托列为 Phase 3.1 后续事项。
4. **Phase 4 — 密码管理器与零明文自动填充**：接入 `//components/autofill` 与 `//components/password_manager`，暴露 `session.passwords` 与 `fillSavedCredential()`，完成 Cherry Studio 凭据管理与导入 UI，以及强制审批的 `list_saved_credentials` / `fill_credential` 工具。

## Alternatives considered

- **采用 `samuelmaddock/electron-browser-shell` / `electron-chrome-extensions`**：用户态 JS 垫片无法触及 Chromium `security_state`、原生 `PasswordFormManager` 启发式识别、`VisitedLink`、`declarativeNetRequest` 或可靠 MV3 Service Worker 隔离，且难以随 Electron 大版本演进。
- **直接引入 `//chrome/browser/ui`**：会将 Electron 强绑定到 Chrome Profile 与 Views UI 内部实现，大幅抬高 Chromium 升级 rebase 成本，并与 Cherry Studio React 浏览器外框及 DataApi 所有权冲突。
- **在 Cherry Studio 应用层纯自研安全、历史与密码识别**：DOM/JS 用户态无法媲美 Chromium 的重定向合并、`:visited` 传播、两步登录/Shadow DOM 表单解析或 `NavigationThrottle`/`DetermineDownloadTarget` 底层拦截能力。
- **直接向智能体工具暴露裸 `downloadURL` 或明文密码**：裸 `downloadURL` 会弹出阻塞式原生保存对话框且缺乏关联校验与限流；明文凭据则会直接泄漏至 LLM 上下文与运行日志。
- **在 Cherry Studio 中手写 `declare module 'electron'` 类型扩展**：手动 `.d.ts` 会与 C++ 实现悄然漂移，掩盖破坏性变更直到运行时才暴露。

## Acceptance criteria

- AC1 — 增强安全、历史、密码、扩展与自动下载能力仅在 `persist:agent-browser` 分区启用，绝不影响 `persist:webview`、`agent-dev-preview` 或 `agent-html-artifact`。(verification: Electron and Cherry Studio partition isolation tests; owner: browser security)
- AC2 — `webContents.getSecurityState()` 与 `security-state-changed` 准确反映 TLS 证书与混合内容，`session.setNavigationSafetyHandler()` 可在导航提交前延迟或阻断请求，Browser Use 在 `dangerous` 页面阻断或强制审批写入操作。(verification: Electron spec and BrowserPageController tests; owner: browser security)
- AC3 — `session.history` 合并重定向记录、提供 Frecency `autocomplete()` 与跨重启 `:visited` 传播，与 `chrome.history` 共享存储，提供 `addUrl()` 任务完成回执、带前置 `Electron.Event` 参数的事件签名与按 URL/时间窗删除的 `deleteUrl()` / `deleteRange()`（同步清理匹配 SQLite 行以防复活），并通过精确毫秒多重度校验、二次确认、在 `withWriteTx()` 内原子更新的 SQLite `app_state` 标记 `browserHistory:nativeMigration` 以及在 `clear()` / `deleteVisitById()` 时使进行中回填失效并等待退出的机制实现旧 `BrowserHistoryService` 数据的非破坏性补全。(verification: Electron spec and main-process history migration tests; owner: browser history)
- AC4 — `session.passwords` 通过 `os_crypt` 加密存储凭据，并在 `<webview>` 或 `WebContentsView` 的 SPA、两步登录和 iframe 表单上触发带宿主坐标换算的 `password-save-prompt` 与 `autofill-suggestions`。(verification: Electron autofill spec and renderer UI tests; owner: browser passwords)
- AC5 — Browser Use 提供无明文的 `list_saved_credentials` 与强制 ToolApproval 的 `fill_credential`，在 C++ 层校验精确 origin 与安全上下文，确保 LLM 记录与日志中零明文凭据。(verification: main-process credential policy tests and Electron E2E; owner: browser control)
- AC6 — `session.extensions` 原生运行 Tier A MV3 API，v1 通过 `ExtensionBrowserDelegate` 委托 `onActionUpdated` 与 `tabs.create` / `tabs.remove` / `tabs.update({ active: true })`（及 action popup），并将 `windows`/`contextMenus`/`sidePanel` 宿主委托列为 Phase 3.1 后续扩展项。(verification: Electron extension spec and main-process/UI extension tests; owner: browser extensions)
- AC7 — `webContents.download()` 返回可追踪关联的 `DownloadItem`，`session.setDownloadPolicyHandler()` 在 `DetermineDownloadTarget` 阶段异步决定放行/弹窗/取消且不阻塞原生保存框，`DownloadItem` 暴露 `guid`、`dangerType`、`insecureStatus` 与 SHA-256 `hash`。(verification: Electron download spec; owner: browser downloads)
- AC8 — 被动点击下载与主动 `download` MCP 调用均落盘至经过路径清洗且不覆盖已有磁盘文件的会话专属目录，对显式 `download` 调用与已追踪重定向跳数执行建连前 URL/DNS SSRF 拦截（`onBeforeRequest`，拒绝任何包含本地/私网/被阻断 IP 的混合 DNS 应答），在 `onHeadersReceived` 与 `DetermineDownloadTarget` 阶段阻断被动 `Content-Disposition: attachment` 下载持久化、可执行文件及 `urlChain` 违规跳转（被动导航首包建连前及预检后 DNS 重绑定拦截列为 v1 范围之外），为跨站/压缩包/明文下载接入 `ToolApproval` 审批，并保留系统隔离标记。(verification: main-process download policy/SSRF tests and Electron E2E; owner: browser control)
- AC9 — `electron.d.ts` 仅由 Electron `docs/api` 生成，Electron 仓库 `spec/` 对照 `electron-api.json` 校验运行时负载（将其随 Fork 发布归档打入产物作为 Fork CI 后续项），启动时校验 `cherry-browser-api` 契约版本，Cherry Studio 通过 `native/` 双向 `AssertExact` Zod 与事件监听签名对齐检查无错误。(verification: Electron API contract spec and TypeScript contract tests; owner: browser platform)
- AC10 — Cherry Studio 在未包含 Fork API 的上游标准 Electron 下运行时输出明确兼容性诊断并优雅降级，不引发非浏览器功能崩溃。(verification: capability-detection unit tests; owner: browser platform)
- AC11 — 站点权限仅可由人工通过 `WebviewPermissionPrompt` / `WebviewSiteInfo` 管理，按 `http:`/`https:` origin 仅在 `persist:agent-browser`（可丢弃的 `MainPersistCache`，有界 256 个 origin LRU——重置、清除站点数据、LRU 淘汰或缓存重置后会重新询问）持久化，关闭/超时/导航拒绝保持瞬态不落盘，且对 `persist:webview`、`agent-dev-preview` 与 `agent-html-artifact` 严格阻断。(verification: permission manager tests, partition IPC tests, and UI tests; owner: browser security)

## Risks

Chromium 大版本升级常调整 `autofill::AutofillClient` 与 `password_manager::PasswordManagerClient` 的虚函数签名；将适配逻辑严格收口在 `shell/browser/` 下独立子目录并避免修改 `patches/chromium/` 可把 rebase 成本控制在局部。Safe Browsing 接口可能受限于 API 配额或地区网络可达性，需通过可插拔的 `setNavigationSafetyHandler` 缓解。`<webview>` guest 在迁移至 `WebContentsView` 前仍可能遇到扩展弹窗焦点与层级边界问题。网页内的 Prompt Injection 可能试图诱导跨站下载或滥用自动填充，必须依赖 C++ 层 origin/安全状态校验与强制 ToolApproval 共同兜底。双仓库并行开发存在二进制与类型版本错配风险，需依靠运行时契约版本握手与跨仓类型检查 CI 拦截。
