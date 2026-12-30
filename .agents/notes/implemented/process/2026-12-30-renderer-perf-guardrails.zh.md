# Agent Note: 渲染层性能 Lint 护栏与 CSS 合成合约

Status: implemented

[English](2026-12-30-renderer-perf-guardrails.md) | 中文

## Problem

生产环境渲染进程 CPU、INP 与堆内存排查（PR #31029 与 PR #31043）定位到四类仅靠人工代码评审难以稳定拦截的高频回归模式：

1. 宽泛的 `transition-all` 以及无条件 GPU 合成层提升（`will-change-transform`、`translate-z-0`、`transform-gpu`），会在虚拟列表行与后台 `<Activity>` 标签页中放大样式重算、INP 延迟与显存占用。
2. 在 `useLayoutEffect` 中同步读取 DOM 几何或样式属性（`getBoundingClientRect`、`getComputedStyle`、`offset*`、`client*`、`scrollWidth`、`scrollHeight`），包括通过同文件辅助函数同步间接调用，在 React 提交 DOM 后触发强制同步回流。
3. 单个组件或 Hook 中堆积大量相互引用的 `useCallback`，容易在 V8 共享 Context 闭包链中长期滞留历史渲染快照。
4. 无限循环 CSS `@keyframes` 动画触及绘制/布局属性（如 `background-position`）或缺失 `@media (prefers-reduced-motion: reduce)` 降级规则。

## Decision

在 `scripts/lint/renderer-perf.mjs` 中新增三条 error 级 Oxlint 规则，作用域覆盖 `src/renderer/**/*.{ts,tsx}`、`packages/ui/src/**/*.{ts,tsx}` 与 `packages/file-preview/src/**/*.{ts,tsx}`（排除测试与 Storybook 文件），并配套 PostCSS 合约测试（`src/renderer/assets/styles/__tests__/cssCompositorContract.test.ts`）接入 CI 验证计划：

- **`renderer-perf/no-broad-transition-or-layer-promotion`**：
  - 全场景禁止 `transition-all`（包含条件分支及 `[...].filter(Boolean).join(' ')` 等静态数组拼接表达式）。
  - 禁止无条件的合成层提升类（`will-change-transform`、`will-change-scroll`、`will-change-contents`、非 CSS 变量任意值 `will-change-[...]`、`transform-[translateZ(0)]`、`[transform:translateZ(0)]`、`translate-z-0`、`transform-gpu`）；同时显式放行基于可见性 CSS 变量的门控写法（`will-change-[var(--visible-animation-will-change,auto)]`）以及仅在活跃交互期间生效的条件提升（例如 `isDragging && 'will-change-transform'`）。
- **`renderer-perf/no-sync-layout-read-in-layout-effect`**：
  - 禁止无依赖数组且包含非纯 `.current = ...` 引用同步逻辑的 `useLayoutEffect`。
  - 禁止在 `useLayoutEffect` 中同步读取 DOM 布局/样式属性，并沿同文件局部函数、外层 `useCallback` 与模块级辅助函数追踪同步调用；放行延迟到 `requestAnimationFrame`、`ResizeObserver`、事件回调或 `useEffect` 内的测量。
- **`renderer-perf/no-chained-callback-cluster`**：
  - 禁止单个组件或 Hook 定义 `>= 8` 个 `useCallback` 且存在 `>= 4` 条互异的有向回调间引用。该阈值可准确识别高风险状态编排组件，同时避免误伤小型内聚 Hook。
- **棘轮基线与清退策略（`scripts/lint/renderer-perf-baseline.mjs`）**：
  - 存量历史命中记录在 `renderer-perf-baseline.mjs` 中，使 CI 在零新增回归前提下立即保持通过。
  - 对 `no-chained-callback-cluster`，每条基线项记录 `{ callbacks, refs }` 上限，阻止已豁免集群继续无声膨胀。
  - 严禁新增基线项或上调上限；相关模块重构清理后应删除条目或下调上限。
- **CSS 合成合约 CI 集成（`scripts/validation/plan.mjs`）**：
  - 由于 `cssCompositorContract.test.ts` 通过 `globSync`/`readFileSync` 扫描样式表而非静态 ES import，`vitest run --changed` 无法在纯 CSS PR 中通过模块图选中该测试。
  - 在 `scripts/validation/plan.mjs` 中注册独立的 `css-compositor` repository 检查任务，凡改动 `src/renderer/**/*.css`、`packages/ui/src/**/*.css` 或 `cssCompositorContract.test.ts` 即自动选中并在 `basic-checks` 中执行。

## Alternatives considered

- **设为 warning 级别**：否决；仓库 CI 强制执行 `oxlint --deny-warnings`，采用 error 级规则配合棘轮基线既能阻止新增回归又不阻塞无关改动。
- **连同条件式活跃交互 `will-change` 一并禁止**：否决；拖拽/缩放画布等场景在活跃运动期间临时提升合成层是合理实践（如 `Artboard.tsx`），一刀切禁止会与诊断修复建议自相矛盾。
- **在测试文件中静态 import 全部 CSS 以触发 Vitest `--changed`**：否决；静态导入全局样式表会引入打包器副作用与样式解析耦合，在 `plan.mjs` 中注册 `repository` 检查任务与现有 `theme` 检查保持完全一致。

## Verification

- AC1 — `pnpm test:scripts scripts/lint/__tests__/renderer-perf.test.ts` 验证全部三条 Oxlint 规则（含数组拼接类名、条件式活跃交互提升放行、外层 `useCallback` 同步布局读取追踪、扇出回调引用计数与基线上限增长拦截）。(verification: unit)
- AC2 — `pnpm test:scripts scripts/__tests__/validationPlan.test.ts` 与 `pnpm test:renderer src/renderer/assets/styles/__tests__/cssCompositorContract.test.ts` 验证 `src/renderer/**` 与 `packages/ui/src/**` 下的纯 CSS 改动均会自动选中 `css-compositor` repository 检查，且全部样式表通过纯合成无限关键帧与 `prefers-reduced-motion` 降级断言。(verification: unit)
- AC3 — `pnpm lint` 在 `scripts/lint/renderer-perf-baseline.mjs` 棘轮基线下全仓库 0 错误、0 警告通过。(verification: cli)

## Consequences

- `renderer-perf.mjs` 的静态分析有意限定为同文件语法级追踪：不解析跨文件辅助函数导入、动态拼接类名或 `.css` 之外运行时注入的样式，这类场景仍由代码评审与运行时剖析覆盖。
- 若未来在 `src/renderer/**` 与 `packages/ui/src/**` 之外新增样式目录，需同步更新 `cssCompositorContract.test.ts` 与 `scripts/validation/plan.mjs`。
