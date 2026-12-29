# Agent Note: 首发前让每类插件声明只维护一份

Status: implemented

[English](2026-12-29-plugin-contribution-declarations.md) | 中文

## 问题

GitHub 插件新增一个评审页面，构建时要把页面打进包里，服务端要提供对应路由，宿主要知道用户从哪里打开它。两份路由表可能不同步。即使旧 React 入口的测试通过，也不能证明用户安装的包能打开这个页面。

## 当前行为与证据

在 `9ed8408bdebe` 上，GitHub 有两个 UI 入口和两份页面列表。Worker ID 和 Hook 也在多处声明。只有测试使用可执行 UI 清单。工具目录的 54 个单项中，有 43 个内部工具会被智能体设置的两个使用方立即过滤。

现在由[正式包服务端](../../../../plugins/github/src/server/official.ts)注册 GitHub 的展示入口。[本地界面激活流程](../../../../src/renderer/services/plugins/pluginActivation.ts)处理不可执行的清单和沙箱页面。[智能体编辑器](../../../../src/renderer/components/resourceCatalog/dialogs/components/builtinTools.ts)与[配置工具](../../../../src/main/ai/agents/agentConfigTool.ts)读取同一份[可配置工具和分组](../../../../src/shared/ai/builtinPluginTools.ts)。

## 限界上下文与领域模型

| 事实 | 维护方 | 使用方和有效期 |
| --- | --- | --- |
| 包身份、版本范围、执行入口、请求的权限和 Worker 协议 | 插件清单 | 安装器和宿主在执行前校验这份签名包。 |
| 包内页面 ID | GitHub 路由表 | 构建按 ID 各生成一个文件，服务端为该版本发布同一组路由。 |
| 展示位置和处理函数 | 插件服务端的 `setup(ctx)` | 每次激活管理自己的注册项。窗口只渲染当前生效的贡献。 |
| 用户可配置的内置工具 | 按服务和工具名索引的共享设置目录 | 编辑弹窗和配置工具在不同智能体运行时使用相同的 ID。主进程负责执行与审批。 |

## 所有权与边界

[单入口提案](../../proposed/simplification/2026-12-30-official-plugin-page-entry.md)只重新评估页面到文件的映射。仍需显式声明展示位置并通过激活检查。

[宿主扩展协议](../architecture/2026-12-28-plugin-host-extensions.md)继续负责展示位置、图标和用户偏好。[窗口生命周期](../architecture/2026-12-16-plugin-ownership-and-lifecycle.md)仍负责原子发布和释放。[内置工具目录决策](../architecture/2026-12-24-agent-builtin-plugin-tool-catalog.md)保留设置的同步读取方式，只覆盖用户可选项。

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

用户通过显式声明的启动项打开评审收件箱，宿主加载已验证的 HTML。若新版包缺少声明的页面，或获准执行的 Worker 绑定了错误的插槽 ID，准备阶段就要失败，不能让新插槽或 Hook 对外可见。释放候选版本，按[在线更新规则](../architecture/2026-12-29-official-plugin-online-updates.md)只恢复仍获授权的已提交版本。修正后的包走同一流程重试。

## 可证伪假设与重新评估条件

若新的可执行界面无法使用服务端、已验证的 Worker 或沙箱页面，先评估缺失能力和信任边界。如果智能体设置需要列出内部工具，先确定使用方和权限模型，再扩展目录。

## 考虑过的替代方案

完整的静态清单可以在初始化前发现遗漏，但每次增加内部工具都要同步修改目录，也无法证明处理函数可用。保留对实际产物、授权和可见选项的检查。额外生成一份清单或通过 IPC 加载设置，都会增加依赖，目前没有其他使用方需要它们。

## 决策

1. **GitHub 界面。** [私有包](../../../../plugins/github/package.json)不再导出 `./ui`。服务端通过 `ctx.registerSurfaces` 一次注册展示位置。包内保留图标、翻译、设置、页面和摘要 Worker。
2. **本地界面。** [UI 清单](../../../../src/shared/utils/pluginManifest.ts)允许通过 `plugin.ui_manifest` 加载 `data`、`declarative` 和 `sandboxed-ui`，拒绝可执行的 `trusted-worker` 界面和保留设置 `allowCommandReplacement`。编程式命令、服务端执行检查和已验证的插槽 Worker 各自独立。
3. **内置工具。** 设置只列可配置工具和分组。[主进程的完整工具目录](../../../../src/main/services/plugins/builtinPluginCatalog.ts)负责执行。目录测试检查唯一性、归属和分组成员。只读分类、策略和偏好仍单独管理。
4. **Worker。** [插槽](../../../../plugins/github/src/slots.ts)从 `plugin.json` 读取 `extensions['com.cherryai.studio'].workers.summary.id`，不设默认值。宿主独立[核对插槽](../../../../src/shared/utils/pluginSurfaces.ts)和执行授权。Worker 未获批准时，仍可显示有效的静态 GenUI 摘要。
5. **页面。** [构建脚本](../../../../plugins/github/vite.config.ts)和[服务端](../../../../plugins/github/src/server/surfaces.tsx)使用同一份[路由表](../../../../plugins/github/src/routes.json)，分别生成 `apps/<id>.html` 和 `routes`。启动项显式声明，[激活时](../../../../src/main/services/plugins/SurfacePublication.ts)逐项核验声明的页面。
6. **Hook。** [SDK](../../../../packages/plugin-sdk/src/server/index.ts) 通过 `ctx.hooks.tap(token, handler, { onError: 'deny' })` 一并接收处理函数和可选策略。[HookRegistry](../../../../src/main/services/plugins/HookRegistry.ts) 校验令牌 ID，策略只允许 `pass` 或 `deny`。观察和收集默认使用 `pass`，转换和策略默认使用 `deny`。本次激活负责释放注册。

[访问控制](../../../../src/main/features/plugins/package/official/access.ts)在注册时拒绝未声明权限的受保护 Hook。调用时检查有效授权和激活代次，丢弃已撤销或过期的结果。错误策略只处理函数执行失败。Git 和 GitHub 的清单保留 `agent.context.provide`。

## 兼容性与迁移

SDK、宿主、插件和测试夹具使用同一套首发契约。没有别名、双读、能力探测、迁移或开发版本升版。可执行 UI 清单无法通过校验。继续支持独立的本地界面、社区包预览和已导入的 MCP 数据。

## 后果

注册测试直接验证用户安装的包。构建仍需使用 `src/ui/assets` 中的 SVG。只维护可见项的目录无法发现漏掉的用户选项，每次增加设置都要验证使用方能读写该选项。

## 验证

- AC1 — GitHub 的 `build.test.ts` 和 `trial.sh --verify` 覆盖两个启动项、标题栏、摘要、主动开启的徽标、工作区来源和面板。试跑逐一比对三张已渲染图片和包内字节，并检查停用后移除入口。
- AC2 — `PluginManagerService.test.ts`、`pluginActivation.test.ts`、`uiPluginRegistry.test.ts` 和 `AgentWorkbench.test.tsx` 检查 IPC、支持的本地界面生命周期、被拒绝的清单和设置，以及编程式命令。
- AC3 — `builtinPluginTools.test.ts`、智能体编辑器测试和 `agentConfigTools.integration.test.ts` 检查两种运行时中的可见 ID、归属、重复项、分组、知识库过滤和已保存的选项。
- AC4 — GitHub 的 `build.test.ts` 单独修改清单的 Worker ID。`SurfacePublication.test.ts` 和 `PluginManagerService.test.ts` 检查 ID 不匹配和 Worker 未获批准时的静态摘要。
- AC5 — 构建夹具新增一条路由，验证 HTML 和服务端路由已生成，启动项仍只有两个。归档和激活测试验证了缺少页面文件时在公开贡献前拒绝候选版本。
- AC6 — SDK 类型检查、Git 和 GitHub 测试、`HookRegistry.test.ts` 和 `PluginRegistryService.test.ts` 覆盖单次注册、默认和自定义错误策略、无效策略、未声明权限、调用期间撤权和释放。
