# Agent Note：错误边界归 @cherrystudio/ui 所有

Status: proposed

[English](2026-12-02-error-boundary-ui-ownership.md) | 中文

## 问题

现在有两份错误边界实现。`src/renderer/components/ErrorBoundary.tsx` 是应用实际在用的一份：它会带着失败分类记录渲染错误，并渲染一个翻译过的 fallback，里面有错误详情、复制、重新加载和 DevTools 操作。`packages/ui/src/components/primitives/error-boundary` 是这个文件的旧拷贝，文件里标着 `Original path: src/renderer/components/ErrorBoundary.tsx`。除了一个 story，没有任何地方 import 它。渲染进程后来的改动它都没有，也无法把 `onError`、`resetKeys`、`fallback` 转给 `react-error-boundary`。

渲染进程还有另外 5 个文件直接 import `react-error-boundary`：两个用的是边界组件本身（`CodeBlockView`、`FilePreview`），三个只用到 `FallbackProps` 类型。错误详情的格式化函数 `src/renderer/utils/errorDetails.ts` 只在渲染进程里，所以 ui 的拷贝另写了一个更弱的 `formatErrorMessage`。

组件代码应该放在 `@cherrystudio/ui`。现在能用的边界留在渲染进程，ui 里又放着一份没人用的，结果改动要改两处，fallback 也有两套设计。

## 方案

`@cherrystudio/ui` 负责错误边界及其展示，渲染进程只补上依赖应用的部分。

| 归 `@cherrystudio/ui` | 由渲染进程注入 |
| --- | --- |
| `ErrorBoundary`：透传 `react-error-boundary` 的全部参数；没有传 `fallback`、`fallbackRender`、`FallbackComponent` 时渲染 `ErrorFallback` | 通过 `onError` 记录渲染错误和失败分类 |
| `ErrorFallback`：提示框、消息、错误详情和 `actions` 插槽 | 通过 props 传入翻译文案 |
| `ErrorDetails`：可折叠、可选中的详情区块 | 重新加载和 DevTools 操作（`ipcApi`），以及带 toast 的复制按钮 |
| `@cherrystudio/ui/utils` 中的 `formatErrorDetails` | |
| `FallbackProps` 类型 | |

- 渲染进程现有的 fallback 移入 ui，成为 `ErrorFallback`，替换旧拷贝和它的 `formatErrorMessage`。渲染进程的 `ErrorBoundary` 变成一层包装，把自己的 logger、翻译文案和操作按钮传给 ui 组件。
- `formatErrorDetails` 从 `src/renderer/utils/errorDetails.ts` 原样移到 `packages/ui/src/utils`，测试一起移过去。`src/renderer/utils/error.ts` 改从 `@cherrystudio/ui/utils` 导入它；这个子路径没有运行时依赖，所以首屏的导入图不会变大。
- `ErrorFallbackDetails` 保留，作为渲染进程对 `ErrorDetails` 的翻译包装。`ErrorFallbackCopyButton` 依赖 toast 服务，继续留在渲染进程。
- `CodeBlockView`、`FilePreview`、`WindowFatalFallback`、`BlockErrorFallback`、`McpServerCard` 改从 `@cherrystudio/ui` 导入边界组件或 `FallbackProps` 类型。
- 根目录 `package.json` 删除 `react-error-boundary`，由 `packages/ui` 声明它。

不在范围内：统一 `WindowFatalFallback` 和 `RouteErrorFallback` 的布局（它们有意把操作按钮放在提示框外面），以及让 `packages/file-preview` 不再自己依赖 `react-error-boundary`。

## 备选方案

- **删除 ui 里没人用的拷贝，归属留在渲染进程。** 改动最小，运行时行为也不变。没有采用，因为共享的界面会继续留在应用层，下一个需要错误边界的包还会再拷贝一份。
- **在 ui 旧拷贝上加参数透传。** 没有采用，因为旧拷贝那套红色、只有英文的 fallback 会变成第二套设计，而应用永远不会显示它。
- **ui 直接转出 `react-error-boundary`，不带 fallback。** 没有采用，因为这会让 ui 变成依赖中转站，fallback 的展示也仍然留在渲染进程。
- **把复制按钮移入 ui。** 没有采用，因为复制后的提示走的是渲染进程的 toast 服务；改成回调传进来，等于为了一个按钮多注入一项依赖。

## 验收标准

- AC1 — `src/` 下没有文件 import `react-error-boundary`，根目录 `package.json` 也不再声明它。 (verification: 仓库搜索与 lockfile diff; owner: ui 维护者)
- AC2 — 在没有传 fallback 参数的 ui `ErrorBoundary` 里，子组件抛错时会渲染带错误详情的 `ErrorFallback`；`resetKeys` 变化时边界会重置。 (verification: ui 单元测试; owner: ui 维护者)
- AC3 — 从 `@cherrystudio/ui/utils` 导入的 `formatErrorDetails` 对带 message 的错误返回 message，能序列化循环引用和 bigint，并去掉 `headers`、`stack`、`request_id`。 (verification: ui 单元测试; owner: ui 维护者)
- AC4 — 渲染进程的默认边界仍然显示翻译后的消息、详情，以及重新加载、复制、DevTools 操作，并且仍然以 `render_failed` 失败分类记录渲染错误。 (verification: renderer 测试; owner: 渲染进程维护者)
- AC5 — 子组件抛错时，`CodeBlockView` 回退到只读查看器，`FilePreview` 回退到插件 fallback。 (verification: renderer 测试; owner: 渲染进程维护者)
- AC6 — 在主窗口强制触发渲染错误时，显示的 fallback 与改动前一致。 (verification: Electron 运行; owner: 渲染进程维护者)

## 风险

- `src/renderer/utils/error.ts` 新增了对 `@cherrystudio/ui/utils` 的导入。这个子路径没有运行时依赖，但 `errorDetails.test.ts` 原有的导入图探针会随格式化函数一起移走，之后渲染进程这边的保证就依赖 ui 的 `no-extraneous-dependencies` lint 规则。
- 使用方不传文案时，ui 的 `ErrorFallback` 默认显示英文。应用总是传入翻译文案，所以只有应用以外的使用方才会看到这个默认值。
