# Agent Note：错误边界归 @cherrystudio/ui 所有

Status: implemented

[English](2026-12-02-error-boundary-ui-ownership.md) | 中文

## 问题

Cherry 原来有两份错误边界实现。应用实际用的是 `src/renderer/components/ErrorBoundary.tsx`：它带着失败分类记录渲染错误，并渲染翻译过的 fallback，里面有错误详情、复制、重新加载和 DevTools 操作。`packages/ui/src/components/primitives/error-boundary` 是这个文件的旧拷贝，文件里标着 `Original path: src/renderer/components/ErrorBoundary.tsx`。除了一个 story，没有任何地方 import 它。渲染进程后来的改动它都没有，也无法把 `onError`、`resetKeys`、`fallback` 转给 `react-error-boundary`。

渲染进程还有另外 5 个文件直接 import `react-error-boundary`：`CodeBlockView` 和 `FilePreview` 用的是边界组件本身，另外 3 个文件只用到 `FallbackProps` 类型。错误详情的格式化函数在 `src/renderer/utils/errorDetails.ts` 里，所以 ui 的拷贝另带了一个更弱的 `formatErrorMessage`。

组件代码应该放在 `@cherrystudio/ui`。能用的边界在渲染进程、没人用的那份在 ui，结果每次改动都有两个地方可改，代码里也有两套 fallback 设计。

## 决定

`@cherrystudio/ui` 负责错误边界及其展示，渲染进程只补上依赖应用的部分。

| 归 `@cherrystudio/ui` | 由渲染进程注入 |
| --- | --- |
| `ErrorBoundary`：透传 `react-error-boundary` 的全部参数；没有传 `fallback`、`fallbackRender`、`FallbackComponent` 时渲染 `ErrorFallback` | 通过 `onError` 记录渲染错误和失败分类 |
| `ErrorFallback`：渲染提示框、消息、错误详情和 `actions` 插槽 | 通过 props 传入翻译文案 |
| `ErrorDetails`：可折叠、可选中的详情区块 | 通过 `ipcApi` 实现的重新加载和 DevTools 操作，以及带 toast 的复制按钮 |
| `formatErrorDetails`，从 `@cherrystudio/ui/utils` 导出 | |
| `FallbackProps` 类型 | |

- 渲染进程原来的 fallback 现在放在 `packages/ui/src/components/primitives/error-boundary/index.tsx` 里，名为 `ErrorFallback`；`ErrorDetails` 取代了原来的 `formatErrorMessage`。`src/renderer/components/ErrorBoundary.tsx` 包装 ui 的边界组件，把自己的 logger、翻译文案和操作按钮传进去。
- `formatErrorDetails` 和 `getErrorDetails` 原样移到 `packages/ui/src/utils/error-details.ts`，测试一起移过去。`src/renderer/utils/error.ts` 改从 `@cherrystudio/ui/utils` 导入格式化函数。
- `ErrorFallbackDetails` 仍是渲染进程对 `ErrorDetails` 的翻译包装。`ErrorFallbackCopyButton` 依赖 toast 服务，所以留在渲染进程。
- `CodeBlockView`、`FilePreview`、`WindowFatalFallback`、`BlockErrorFallback`、`McpServerCard` 改从 `@cherrystudio/ui` 导入边界组件或 `FallbackProps`。
- 根目录 `package.json` 不再声明 `react-error-boundary`，改由 `packages/ui` 声明。

## 备选方案

- **删除 ui 里没人用的拷贝，归属留在渲染进程。** 改动最小，运行时行为也不变。没有采用，因为共享的界面会继续留在应用层，下一个需要错误边界的包还会再拷贝一份。
- **在 ui 旧拷贝上加参数透传。** 没有采用，因为旧拷贝那套红色、只有英文的 fallback 会变成第二套设计，而应用永远不会显示它。
- **ui 直接转出 `react-error-boundary`，不带 fallback。** 没有采用，因为这会让 ui 变成依赖中转站，fallback 的展示也仍然留在渲染进程。
- **把复制按钮移入 ui。** 没有采用，因为复制后的提示走的是渲染进程的 toast 服务；改成回调传进来，等于为了一个按钮多注入一项依赖。

## 影响

- 详情区块现在用 Tailwind 的 `select-text` 让文字可选中，不再用渲染进程全局的 `.selectable` class。两者的计算值都是 `user-select: text`。
- `src/renderer/utils/error.ts` 现在依赖 `@cherrystudio/ui/utils`。原来 `errorDetails.ts` 的导入图探针随文件一起删除了。首屏导入图保持轻量这一点，仍由 `src/renderer/components/__tests__/ErrorBoundary.test.tsx` 里检查 zod/ai/axios 的探针守住；ui 的 `no-extraneous-dependencies` lint 规则也让它无法再 import 未声明的包。
- 使用方不传文案时，ui 的 `ErrorFallback` 显示英文。应用总是传入翻译文案。
- 渲染进程测试会全局 mock `@cherrystudio/ui`，所以 `tests/renderer.setup.ts` 和自带 mock 的两个 `FilePreview` 测试改为加载真实的 error-boundary 模块。
- 仍不在范围内：统一 `WindowFatalFallback` 和 `RouteErrorFallback` 的布局（它们把操作按钮放在提示框外面），以及让 `packages/file-preview` 不再自己依赖 `react-error-boundary`。

## 验证

- AC1 — 仓库搜索确认 `src/` 和 `tests/` 下没有任何地方 import `react-error-boundary`。根目录 `package.json` 不再声明它，`pnpm-lock.yaml` 的 diff 只删除了根 importer 那一条，根目录 `node_modules` 也不再链接这个包。
- AC2 — `pnpm test:pkg:ui packages/ui/src/components/primitives/__tests__/error-boundary.test.tsx` 的 4 个用例通过：默认 fallback 显示抛出的错误详情；传入的 `fallback` 元素会替换它；`onError` 收到抛出的错误；`resetKeys` 变化后重新渲染子组件。
- AC3 — `pnpm test:pkg:ui packages/ui/src/utils/__tests__/error-details.test.ts` 的 12 个用例通过，都是从渲染进程移过来的：message 透传、循环引用的 cause、bigint 值、空输入、去掉 `headers`、`stack`、`request_id`，以及原 `error.test.ts` 里 `getErrorDetails` 的用例。
- AC4 — `src/renderer/components/__tests__/ErrorBoundary.test.tsx` 通过。它覆盖：以 `render_failed` 分类记录日志；调用方的 `onError` 与这份日志组合使用；详情、复制、DevTools 和重新加载操作；以及导入图探针。
- AC5 — `CodeBlockView.test.tsx` 的"编辑器渲染失败时回退到只读查看器"用例，在 ui 边界忽略 `fallback` 时会失败，恢复后通过。`FilePreviewPlugin.test.tsx` 的"插件渲染失败被限制在预览区域内"用例通过。受影响的 15 个渲染进程测试文件全部通过（222 个用例）。
- AC6 — 在开发版 Electron 实例里，通过 CDP 把主窗口中面积最大、`FallbackComponent` 为 `DefaultFallback` 的边界强制切到出错状态。先在用 HMR 换回的改动前渲染进程文件上做一次，再在新文件上做一次。折叠和展开两种状态的截图逐字节一致。DOM 树、文本和按钮顺序都相同，唯一的差别是 `<pre>` 由 `selectable` 改为 `select-text`，两次运行中 `user-select` 的计算值都是 `text`。
