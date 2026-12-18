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
---

# 插件依赖

[English](README.md) | 中文

给 [VCS](../../../../plugins/vcs/package.json) 或 [GitHub](../../../../plugins/github/package.json) 插件引入模块时，先判断运行时由谁提供。即使应用和插件都用到了同一个库，也不一定要共享实例。

## 选择依赖字段

| 字段 | 适用场景 | 示例 |
| --- | --- | --- |
| `peerDependencies` | 插件接入宿主提供的运行时或上下文。 | `react`、`@cherrystudio/plugin-sdk`、`@cherrystudio/ui` |
| `dependencies` | 插件在内部使用该库，可以自行选择兼容版本。 | `lucide-react`、`swr`、`@tanstack/react-virtual`、`zod` |
| `devDependencies` | 插件在本地开发、类型检查或测试时需要该包。 | TypeScript、Vitest、本地测试用的 React |

宿主提供的这三个 peer 都应设为必需。两个插件的组件都挂载在宿主的 React 树中。如果插件另带一份 SDK，就会创建独立的[插件作用域](../../../../packages/plugin-sdk/src/ui/scope.ts)，导致 `usePluginRpcClient` 等 Hook 无法读取宿主提供的上下文。同理，另带一份 UI 库也会让组件无法读取宿主的 [Portal 上下文](../../../../packages/ui/src/components/primitives/portal-container.tsx)。即使服务端入口可以脱离 UI 运行，UI 入口仍然需要这些依赖。

插件直接导入的库都要在自己的清单中声明，即使应用已经使用了该库。例如，分支选择器自行管理 SWR 缓存和虚拟列表，无需通过 [Plugin SDK](../../../../packages/plugin-sdk/README.md) 暴露这两个库。

## 宿主如何加载插件

应用目前通过静态导入注册 VCS 和 GitHub 的[服务端入口](../../../../src/main/services/plugins/registerBuiltinPlugins.ts)和 [UI 入口](../../../../src/renderer/services/plugins/registerBuiltinUiPlugins.ts)，由[应用构建配置](../../../../electron.vite.config.ts)解析工作区模块。声明 peer 本身不会将模块排除在构建产物之外，也不会提供运行时加载机制。

[插件管理器](../../../../src/main/features/plugins/PluginManagerService.ts)从 `plugin.json` 读取声明式 UI 扩展。已安装的插件包不能要求宿主解析任意 npm 导入。

加载官方原生插件需要显式配置信任客户端。[构建器](../../../../scripts/official-plugins/build.ts)负责打包插件的内部依赖。[链接器](../../../../src/main/features/plugins/package/official/link.ts)在构建和激活时按同一份公开模块清单检查导入。[运行时](../../../../src/main/features/plugins/package/official/runtime.ts)将各入口绑定到宿主的模块实例。原生代码以宿主权限运行，导入检查不提供沙箱隔离。

如果插件包包含 UI，主窗口必须先验证其扩展项，插件管理器才能提交激活结果。每个参与的[窗口注册表](../../../../src/renderer/services/plugins/uiPluginRegistry.ts)独立发布已提交激活代次的扩展项和作用域样式，并在禁用或销毁时移除它们。只要内置 GitHub 插件仍在注册表中，宿主就会拒绝加载官方 GitHub 插件包。
