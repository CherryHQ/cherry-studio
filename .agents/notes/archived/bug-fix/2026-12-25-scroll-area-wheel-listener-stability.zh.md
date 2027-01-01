# Agent Note: 在内容尺寸变化时保持 ScrollArea 滚轮监听稳定

Status: implemented

[English](2026-12-25-scroll-area-wheel-listener-stability.md) | 中文

## Problem

流式回复期间，消息内容高度每个 chunk 都会变化。Radix `ScrollAreaScrollbarImpl` 在一个 effect 中注册 document 级 `wheel` 监听，其依赖包含 `maxScrollPos = sizes.content - sizes.viewport`。因此每次内容高度变化都会为每个 ScrollArea 滚动条移除并重新添加一次 `document.addEventListener('wheel')`。带插桩的流式探针在单次 160-chunk 流中测得 238 次 `wheel@document` 添加与移除，放大了 JS 事件监听抖动并让 Blink/Oilpan 垃圾累积到 GC。

## Decision

扩展现有 `@radix-ui/react-scroll-area@1.4.0` 补丁：将 `maxScrollPos` 放进 ref，在 wheel handler 内读取 `maxScrollPosRef.current`；从 effect 依赖中移除 `maxScrollPos`，使 document wheel 监听在每个挂载的滚动条生命周期内只注册一次，不再随内容高度变化反复卸载/重挂。wheel 事件落到滚动条 thumb 时仍读取最新滚动范围，行为保持不变。

## Alternatives considered

- 在本地包装 ScrollArea：`maxScrollPos` 是 Radix `ScrollAreaScrollbarImpl` 内部状态，包装层无法稳定其 effect。
- 移除 document wheel 监听：会破坏指针位于滚动条 thumb 上时的滚轮处理。
- 对内容尺寸更新做节流/防抖：会改变滚动条几何并引入可见延迟。

## Consequences

内容尺寸变化不再反复切换 document wheel 监听；滚动条上的指针滚轮行为不变。该修改并入现有 ScrollArea 补丁，未来升级 Radix 时需要重新审查。本修复解决监听抖动，不解决流式过程中观察到的另一部分临时 Blink/Oilpan 分配增长。

## Verification

- Regression — 本地内存探针，160-chunk × 40ms 流式回复：`wheel@document` 添加 238 → 2；`addEventListener`/`removeEventListener` 总数 291/269 → 55/33；流式期间 `JSEventListeners` 增长约 +680 → +68（GC 前）；embedder heap 峰值仍为临时分配，GC 后回到基线附近。
- Regression — `MessageVirtualList.test.tsx`、`chatVirtualizerRuntime.test.tsx`、`StreamText.test.tsx`：124/124 通过（使用打补丁后的依赖）。
- `pnpm install --ignore-scripts --frozen-lockfile` 与 `pnpm-lock.yaml` 中补丁 hash 更新：通过。
