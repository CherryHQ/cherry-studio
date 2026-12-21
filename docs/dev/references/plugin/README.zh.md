---
description: VCS 和 GitHub 插件如何声明宿主提供的模块、插件自身的依赖和开发工具
sources:
  - plugins/vcs/package.json
  - plugins/github/package.json
  - packages/plugin-sdk/src/ui/scope.ts
  - packages/ui/src/components/primitives/portal-container.tsx
  - src/main/services/plugins/registerBuiltinPlugins.ts
  - src/renderer/services/plugins/registerBuiltinUiPlugins.ts
  - src/main/features/plugins/PluginManagerService.ts
  - src/main/features/plugins/package/community.ts
  - scripts/official-plugins/package.ts
  - scripts/official-plugins/registry.ts
---

# 插件依赖

[English](README.md) | 中文

给 [VCS](../../../../plugins/vcs/package.json) 或 [GitHub](../../../../plugins/github/package.json) 插件引入模块时，先判断运行时由谁提供。即使应用和插件都用到了同一个库，也不一定要共享实例。

## 所有权与防腐层（Ownership & ACL）

- **插件 SDK 契约（`packages/plugin-sdk`）**：拥有封闭的宿主子路径导出与 React 插件作用域（`packages/plugin-sdk/src/ui/scope.ts`），确保 `src/shared`、`src/ui` 与 `src/server` 与禁止的运行时或宿主导入保持隔离。
- **内置插件注册（`src/main/services/plugins/registerBuiltinPlugins.ts`、`src/renderer/services/plugins/registerBuiltinUiPlugins.ts`）**：通过静态导入将内置工作区插件（`plugins/vcs`、`plugins/github`）接入主进程与渲染进程，并由 `electron.vite.config.ts` 在构建期解析工作区模块。
- **外部插件包与技能管理器（`src/main/features/plugins/PluginManagerService.ts`）**：负责 `plugin.json` 发现、预览与授权绑定（发起者、访问摘要、提交哈希与 TTL）、包路径越界校验、官方插件激活以及 MCP/技能投影（`src/main/features/plugins/projection/`）。
- **宿主共享 UI 上下文（`packages/ui/src/components/primitives/portal-container.tsx`）**：通过必需的 `peerDependencies` 提供共享 React Portal 与 UI 上下文，而非由各插件各自打包副本。

## 选择依赖字段

| 字段 | 适用场景 | 示例 |
| --- | --- | --- |
| `peerDependencies` | 插件接入宿主提供的运行时或上下文。 | `react`、`@cherrystudio/plugin-sdk`、`@cherrystudio/ui` |
| `dependencies` | 插件在内部使用该库，可以自行选择兼容版本。 | `lucide-react`、`swr`、`@tanstack/react-virtual`、`zod` |
| `devDependencies` | 插件在本地开发、类型检查或测试时需要该包。 | TypeScript、Vitest、本地测试用的 React |

宿主提供的这三个 peer 都应设为必需。两个插件的组件都挂载在宿主的 React 树中。如果插件另带一份 SDK，就会创建独立的[插件作用域](../../../../packages/plugin-sdk/src/ui/scope.ts)，导致 `usePluginRpcClient` 等 Hook 无法读取宿主提供的上下文。同理，另带一份 UI 库也会让组件无法读取宿主的 [Portal 上下文](../../../../packages/ui/src/components/primitives/portal-container.tsx)。即使服务端入口可以脱离 UI 运行，UI 入口仍然需要这些依赖。

插件直接导入的库都要在自己的清单中声明，即使应用已经使用了该库。例如，分支选择器自行管理 SWR 缓存和虚拟列表，无需通过 [Plugin SDK](../../../../packages/plugin-sdk/README.md) 暴露这两个库。

在 `package.json` 中声明插件依赖，只导入其 `./contract` 导出。例如，GitHub 将 `@cherrystudio/plugin-vcs/contract` 的公共令牌和辅助函数打入自己的包。相对导入应保留在公开入口所在的目录内。宿主提供共享 SDK。提供方可能已停用或尚未安装，因此在使用时调用 `ctx.getProviders(token)`。构建依赖不会授予权限或触发安装。

## 宿主如何加载插件

应用目前通过静态导入注册 VCS 和 GitHub 的[服务端入口](../../../../src/main/services/plugins/registerBuiltinPlugins.ts)和 [UI 入口](../../../../src/renderer/services/plugins/registerBuiltinUiPlugins.ts)，由[应用构建配置](../../../../electron.vite.config.ts)解析工作区模块。声明 peer 本身不会将模块排除在构建产物之外，也不会提供运行时加载机制。

[插件管理器](../../../../src/main/features/plugins/PluginManagerService.ts)从 `plugin.json` 读取声明式 UI 扩展。已安装的插件包不能要求宿主解析任意 npm 导入。

加载官方原生插件需要显式配置信任客户端。插件自行选择构建工具和源码布局。在 `plugins/github` 下运行 `node --run build`，通过 GitHub 插件的 [Vite 配置](../../../../plugins/github/vite.config.ts)构建插件。在配置文件中从 `@cherrystudio/plugin-cli/vite` 导入 `cherryPlugin`，将 `cherryPlugin()` 添加到插件数组。在插件目录下通过 `--mode server` 或 `--mode ui` 运行 Vite。[适配器](../../../../packages/plugin-cli/src/vite.ts)在打包前按插件的依赖声明检查契约导入，并将 [`@cherrystudio/plugin-sdk/build`](../../../../packages/plugin-sdk/src/shared/hostImports.ts) 的 `allowedImports(side)` 所列模块保留为外部依赖。链接器使用同一份清单，独立于 Vite 运行。

在仓库根目录运行 `node --import tsx scripts/official-plugins/cli.ts pack plugins/github/dist artifacts`，通过 `libnpmpack` 离线封装构建目录。其他工具也可以提供相同布局，每个声明的入口对应一个扁平 ESM 文件，UI 作用域样式可选。[链接器](../../../../src/main/features/plugins/package/official/link.ts)在封装、回验、签名和激活时检查外部模块和 CSS 作用域。[运行时](../../../../src/main/features/plugins/package/official/runtime.ts)将各入口绑定到宿主的模块实例。原生代码以宿主权限运行，导入检查不提供沙箱隔离。

把 UI 样式放在一个 `@scope ([data-cherry-plugin="cherry.github"])` 块中，使用清单中的插件 ID。作用域限制选择器。对于 `@property`、`@keyframes` 和具名 `@layer` 块，用 `@cherrystudio/plugin-cli/vite` 的 `pluginCssPrefix(pluginId)` 为定义和引用加上前缀，例如 `--cherry_github__size` 和 `cherry_github__spin`。后缀可以包含 ASCII 字母、数字和连字符。允许嵌套 `@media`、`@supports`、`@container`、`@starting-style` 和 `@scope`。链接器会拒绝其他 at 规则。

链接器根据宿主导出检查具名导入和默认导入。修改非 Node 宿主模块的导出后，运行 `UPDATE_PLUGIN_EXPORTS=1 pnpm exec vitest run packages/plugin-cli/tests/hostExports.test.ts`，检查[生成的名称清单](../../../../src/main/features/plugins/package/official/hostExports.json)。CI 会将清单与宿主模块进行比对。运行时在执行入口前再次检查绑定。

如果插件包包含 UI，主窗口必须先验证其扩展项，插件管理器才能提交激活结果。每个参与的[窗口注册表](../../../../src/renderer/services/plugins/uiPluginRegistry.ts)独立发布已提交激活代次的扩展项和作用域样式，并在禁用或销毁时移除它们。只要内置 GitHub 插件仍在注册表中，宿主就会拒绝加载官方 GitHub 插件包。

## 不变量

- `INV-PLUGIN-01` — `@cherrystudio/plugin-sdk` 仅暴露封闭的宿主自有子路径导出，保持 `src/shared`、`src/ui` 与 `src/server` 与禁止的运行时或宿主导入隔离，并使其直接依赖与 `pnpm-lock.yaml` 保持一致。（执行保障：`packages/plugin-sdk/tests/boundary/dependencies.test.ts`）
- `INV-PLUGIN-02` — 内置插件（`plugins/vcs`、`plugins/github`）强制执行独立的服务端与 UI TypeScript 边界：不允许使用宿主路径别名，服务端入口禁用 DOM 全局对象，UI 入口禁用 Node 全局对象。（执行保障：`plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts`、`plugins/github/src/server/__tests__/moduleBoundaries.test.ts`）
- `INV-PLUGIN-03` — `PluginManagerService` 将官方插件安装授权绑定到单个发起者、访问摘要与提交哈希，拒绝过期或已撤销的预览，并拒绝覆盖磁盘上冲突的归档字节。（执行保障：`src/main/features/plugins/__tests__/PluginManagerService.test.ts`）
- `INV-PLUGIN-04` — 插件托管的 MCP 服务器从所属插件投影只读 `sourcePluginEnabled` 字段，在父插件禁用时禁用 UI 启用开关，并在出站 DTO 与服务写入前剥离该只读字段。（执行保障：`src/main/data/services/__tests__/McpServerService.test.ts`）
- `INV-PLUGIN-05` — 社区与官方插件打包渠道保持严格隔离：`--community` 拒绝保留的 `cherry.*`、`builtin.*` 与 `@cherrystudio/*` 命名空间，官方校验拒绝社区压缩包，且两者均不执行包内代码。（执行保障：`scripts/official-plugins/community.test.ts`）
- `INV-PLUGIN-06` — 社区目录锁定拒绝修改已锁定版本的字节，在下架时保留身份绑定而不触发紧急撤销，并将宿主侧社区预览限制为只读、不启用原生执行。（执行保障：`scripts/official-plugins/registry.test.ts`）

## 已废弃与反模式（Deprecated & Anti-patterns）

- **各自打包宿主 peer 的独立副本**：绝不可将 `react`、`@cherrystudio/plugin-sdk` 或 `@cherrystudio/ui` 移出必需的 `peerDependencies`（也不可因服务端入口无 UI 而设为可选）；独立副本会割裂 `usePluginRpcClient` 作用域与宿主 Portal 上下文。
- **依赖未声明的宿主依赖或宿主路径别名**：插件直接导入的每个库都必须声明在自身 `package.json` 中，且禁止使用宿主路径别名、服务端 DOM 全局对象或 UI 端 Node 全局对象。
- **指望 `PluginManagerService` 为 UI 插件解析任意 npm 导入**：外部 UI 扩展通过 `plugin.json` 声明；独立分发的插件必须自行打包内部依赖并显式解析宿主共享模块。
- **绕过预览授权绑定或覆盖冲突归档**：官方插件安装必须校验发起者、摘要与提交锁定，并拒绝覆盖磁盘上不匹配的归档字节。
