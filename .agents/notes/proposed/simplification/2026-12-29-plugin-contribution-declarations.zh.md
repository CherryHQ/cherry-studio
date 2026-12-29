# Agent Note: 首发前让每类插件声明只维护一份

Status: proposed

[English](2026-12-29-plugin-contribution-declarations.md) | 中文

## 问题

GitHub 插件新增一个评审页面，构建时要把页面打进包里，服务端要提供对应路由，宿主要知道用户从哪里打开它。两份路由表可能不同步。即使旧 React 入口的测试通过，也不能证明用户安装的包能打开这个页面。

## 当前行为与证据

在 `9ed8408bdebe` 上，以下六处存在重复声明或缺少生产调用方。

| 范围 | 证据 |
| --- | --- |
| GitHub 界面 | [package.json](../../../../plugins/github/package.json) 的私有导出 `./ui` 重复注册了七个展示位置。[正式包入口](../../../../plugins/github/src/server/official.ts)调用 `ctx.registerSurfaces`。桌面端没有导入 `githubUiPlugin`。构建仍从 `src/ui/assets` 读取三个 SVG。 |
| 本地界面 | [主进程](../../../../src/main/features/plugins/PluginManagerService.ts)排除本地 `trusted-worker` 界面，官方包返回 `surfaces`。只有测试向 [registerManifest](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) 传入 Worker 激活函数。 |
| 内置工具 | [共享目录](../../../../src/shared/ai/builtinPluginTools.ts)的 54 条单项记录中有 43 条内部工具。[智能体编辑弹窗](../../../../src/renderer/components/resourceCatalog/dialogs/components/builtinTools.ts)和[配置工具](../../../../src/main/ai/agents/agentConfigTool.ts)都先选取另外 11 条，再应用各自的规则。Browser 和 Computer Use 另有分组。 |
| Worker | [plugin.json](../../../../plugins/github/plugin.json) 和[插槽定义](../../../../plugins/github/src/slots.ts)分别写了一遍 `github-pr-summary`。[Worker 构建脚本](../../../../plugins/github/build.mjs)已经从清单读取入口。 |
| 页面 | [构建脚本](../../../../plugins/github/vite.config.ts)和[服务端](../../../../plugins/github/src/server/surfaces.tsx)分别列出 `detail`、`inbox`、`issues` 和 `create`。 |
| Hook | [Git](../../../../plugins/vcs/src/server/index.ts) 和 [GitHub](../../../../plugins/github/src/server/index.ts) 先列出 Hook 并指定 `onError: 'pass'`，又在初始化时注册相同的令牌。[注册表](../../../../src/main/services/plugins/PluginRegistryService.ts)既查这份列表，也独立检查权限。 |

## 限界上下文与领域模型

| 事实 | 维护方 | 使用方和有效期 |
| --- | --- | --- |
| 包身份、版本范围、执行入口、请求的权限和 Worker 协议 | 插件清单 | 安装器和宿主在执行前校验这份签名包。 |
| 包内页面 ID | GitHub 路由表 | 构建按 ID 各生成一个文件，服务端为该版本发布同一组路由。 |
| 展示位置和处理函数 | 插件服务端的 `setup(ctx)` | 每次激活管理自己的注册项。窗口只渲染当前生效的贡献。 |
| 用户可配置的内置工具 | 按服务和工具名索引的共享设置目录 | 编辑弹窗和配置工具在不同智能体运行时使用相同的 ID。主进程负责执行与审批。 |

## 所有权与边界

[宿主扩展协议](../../implemented/architecture/2026-12-28-plugin-host-extensions.md)继续负责展示位置、图标和用户偏好。移除可执行 UI 清单路径后，[窗口生命周期](../../implemented/architecture/2026-12-16-plugin-ownership-and-lifecycle.md)仍负责原子发布和释放。[内置工具目录决策](../../implemented/architecture/2026-12-24-agent-builtin-plugin-tool-catalog.md)保留设置的同步读取方式。用新的测试验证两个使用方后，取消完整复制内部工具的要求。

[托管 MCP](../architecture/2026-12-29-official-plugin-hosted-mcp.md)遵循同一原则。插件注册一次服务，用户按智能体挂载，工具列表由 `tools/list` 提供。安装清单和内置工具目录都无需维护这份列表。

## 不变量

1. 插件只维护一份数据，宿主仍独立校验签名包字节、版本范围、协议、显式展示位置及有效的 `hostAccess` 授权。
2. 打包页面不会自动增加入口。Hook 的错误策略不能授予权限。工具出现在设置里也不代表获准执行。
3. 保持贡献 ID 和 `disabledTools` 键稳定。只有明确加入设置目录的工具才对用户可见。

## 生命周期、失败与恢复

```mermaid
flowchart TD
    R[GitHub route IDs] --> B[HTML files]
    R --> S[Server bundle]
    M[Manifest with Worker ID] --> S
    M --> V[Host verifies signed archive]
    B --> V
    S --> V
    V --> H[Run Server setup privately]
    H --> C[Check pages, slots and grants]
    C -->|valid| P[Commit and publish once]
    C -->|invalid| D[Discard candidate registrations]
```

用户通过显式声明的启动项打开评审收件箱，宿主加载已验证的 HTML。若新版包缺少声明的页面，或获准执行的 Worker 绑定了错误的插槽 ID，准备阶段就要失败，不能让新插槽或 Hook 对外可见。释放候选版本，按[在线更新规则](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)只恢复仍获授权的已提交版本。修正后的包走同一流程重试。

## 可证伪假设与重新评估条件

如果生产环境中的已安装插件确实能加载可执行 UI JSON，删除加载器前要先复现该用例，明确它应使用的注册入口。如果智能体设置需要列出内部工具，先确定使用方和权限模型，再扩展目录。

## 考虑过的替代方案

完整的静态清单可以在初始化前发现遗漏，但每次增加内部工具都要同步修改目录，也无法证明处理函数可用。保留对实际产物、授权和可见选项的检查。额外生成一份清单或通过 IPC 加载设置，都会增加依赖，目前没有其他使用方需要它们。

## 提案

1. **GitHub 界面。** 删除 `plugins/github/src/ui/index.ts`、私有导出 `./ui` 和仅供旧注册使用的代码。先把行为验证移到正式包，再移除旧测试夹具。保留构建使用的 SVG、翻译、设置、页面、Worker 和共享代码。GitHub 只通过正式包的服务端注册。
2. **本地界面。** 从 [UI 清单](../../../../src/shared/utils/pluginManifest.ts)删除 `trusted-worker` 分支及其命令、菜单、子菜单、快捷键和 Hook 声明。移除 [compileEntries](../../../../src/renderer/services/plugins/pluginManifest.ts)、`registerManifest` 和 [workerActions](../../../../src/renderer/services/plugins/pluginActivation.ts) 适配逻辑。通过 `plugin.ui_manifest` 验证 `data`、`declarative`、`sandboxed-ui`。静态设置继续禁止声明 `allowCommandReplacement`。保留代码注册的界面命令、服务端的 `trusted-worker` 执行检查和已验证的插槽 Worker。
3. **内置工具。** 共享目录只维护用户可配置的单项和分组。删除 `internal()`、`exposure` 和两处针对该字段的过滤。将[全量一致性测试](../../../../src/main/services/plugins/__tests__/builtinPluginTools.test.ts)改为检查可见项唯一、归属正确及分组一致。[主进程的完整工具清单](../../../../src/main/services/plugins/builtinPluginCatalog.ts)、只读分类、审批策略和偏好保持不变。
4. **Worker。** 摘要插槽从 `plugin.json` 读取 `extensions['com.cherryai.studio'].workers.summary.id`，不设默认 ID。宿主仍独立[核对插槽](../../../../src/shared/utils/pluginSurfaces.ts)和 Worker 执行授权。未获 Worker 执行许可时，仍可展示经过校验的静态 GenUI 文档。
5. **页面。** 构建脚本和服务端共用一份纯数据路由表，分别生成 `apps/<id>.html` 和 `routes`。构建时不执行服务端代码。启动项继续显式声明，激活时[逐项检查已声明的页面](../../../../src/main/services/plugins/SurfacePublication.ts)。
6. **Hook。** 删除 [ServerPluginModule.hooks](../../../../packages/plugin-sdk/src/server/index.ts) 和注册表的重复查找。通过 `ctx.hooks.tap(token, handler)` 注册处理函数。需要覆盖错误策略时使用 `ctx.hooks.tap(token, handler, { onError: 'deny' })`。注册时校验令牌 ID 和显式传入的策略。[HookRegistry](../../../../src/main/services/plugins/HookRegistry.ts) 统一提供默认值，观察和收集默认 `pass`，转换和策略默认 `deny`。显式取值只允许 `pass` 或 `deny`。释放句柄仍归本次激活管理。

受保护的 Hook 在注册时由[权限检查](../../../../src/main/features/plugins/package/official/access.ts)拒绝未声明的访问。调用前检查有效授权和激活代次，异步返回后丢弃授权已撤销或代次已过期的结果。错误策略只处理执行失败。Git 和 GitHub 的清单继续声明 `agent.context.provide`。

## 兼容性与迁移

这些开发期契约尚未发布。SDK、宿主、插件和测试夹具一起更新。不加别名、双读、能力探测或数据迁移，也不为区分开发版本而升版。直接拒绝不支持的可执行 UI 清单，不做转换。继续支持独立的本地界面、社区包预览和已导入的 MCP 数据。

## 验收标准

- AC1 — 私有包不再导出 `./ui`。桌面端不导入 GitHub UI，启用正式包后，两个启动项、页头、摘要、用户主动开启的徽标、工作区来源和侧栏面板在各自适用场景中都只出现一次。三个包内 SVG 正常显示，停用后入口消失。（验证：GitHub 构建测试与隔离 Electron 试跑）
- AC2 — UI 清单校验拒绝 `trusted-worker`，可执行 UI 清单不发布任何贡献。有效的本地主题、声明式面板、沙箱页面和工作区选项可以通过 IPC 加载和卸载。保留字段仍受保护，代码注册的命令可用。（验证：PluginManagerService、pluginActivation 和 AgentWorkbench 测试）
- AC3 — 新增内部工具无需修改共享目录，不会增加设置项或可配置 ID。归属错误与重复项无法通过校验。两个运行时的可见 ID、知识库过滤、分组和已保存的禁用选择保持不变。（验证：内置目录、智能体编辑弹窗和 agentConfigTool 测试）
- AC4 — 夹具中只改清单的摘要 ID，打包后的插槽 ID 随之变化。获准执行的 Worker 绑定错误 ID 时，宿主拒绝发布。未授予 Worker 执行权限时，仍可通过 GenUI 渲染有效摘要。（验证：打包和界面发布测试）
- AC5 — 只在测试夹具的路由表中新增一项，产物就多出对应的 HTML 文件，服务端也发布该路由。GitHub 在启动台只提供 `inbox` 和 `issues`。删除任一已声明的文件，候选版本被拒绝且没有部分更新可见。（验证：插件包与激活测试）
- AC6 — SDK 移除 `ServerPluginModule.hooks`。Git 和 GitHub 各自只注册一次所需的 Hook。处理函数抛错时遵循所属模式的默认策略或显式覆盖。无效策略和未声明授权的受保护 Hook 会导致准备失败。调用中撤销授权会丢弃结果，释放后不再调用。（验证：SDK 类型、HookRegistry 和 PluginRegistryService 测试）

## 风险

只测旧 UI 入口可能漏掉正式包的功能缺失。移除旧夹具前，要在正式包上验证相同的用户操作。仅维护可见项的目录无法发现本应新增却漏掉的设置。每次新增用户选项都要验证使用方能读写该选项。
