# Agent Note: 随生成图片记录请求尺寸

Status: implemented

[English](2026-12-15-painting-requested-size-receipt.md) | 中文

## Problem

#27612 合入后，只要 `showDraftSize` 判定草稿和输出记录的提供商与模型一致，画板就会用可编辑草稿中的尺寸显示请求尺寸标签。在 #27896 中，用户从 DALL-E 3 切换到 Qwen Image 再切回来，草稿尺寸就恢复为模型默认值。虽然用户请求和收到的图片尺寸都是 1792×1024，画板却显示 `1024×1024 → 1792×1024`。

在同一模型下修改尺寸，或重新加载后再次打开该历史记录，也可能改变标签。当前草稿可能包含用户从未提交的修改。

## Decision

提交时，`requestedSizeFromParams` 从清理后的最终参数中读取一次请求尺寸。它按顺序检查 `SIZE_PREVIEW_KEYS`，跳过空白值、`auto` 和 `custom`，并保留 `1K` 等规范值。迁移 `0057` 新增允许为空的回执字段 `painting.requested_size`，不设默认值，也不回填历史数据。

生成成功后，PATCH 请求同时提交 `requestedSize` 和输出文件。普通保存不提交该字段。加载历史记录和同步结果时，回执独立于草稿传递。

有输出文件时，画板显示回执中记录的请求尺寸，缺少回执时省略该标签。没有输出文件时，画板沿用草稿尺寸标签。

## Alternatives considered

- 沿用 #27612 的判断方式仍会出错，因为提供商和模型 ID 相同时，请求尺寸和草稿尺寸也可能不同。
- 从原有绘画记录中无法找回请求尺寸。该记录只保存生成时的固定回执。草稿仅保存在渲染进程的 React 状态中，退出时即丢弃。
- 将回执存入草稿的 `params` 会让后续编辑覆盖回执。
- 回填旧记录只能靠猜测。用户已能从返回图片的像素尺寸得知图片的实际大小。

## Consequences

标签不再取决于模型是否一致。旧记录的请求尺寸保持为 `NULL`，画板仍显示图片的实际尺寸，省略请求尺寸标签。

## Verification

- Regression — `Artboard.test.tsx`: 检查草稿尺寸与回执冲突或来回切换模型两次后，画板仍显示回执中的尺寸。
- Regression — `canonicalGenerate.test.ts`: 检查清理后的尺寸、占位值的跳过规则和规范值的保留。
- Regression — `paintingMappers.test.ts`、`usePaintingHistory.test.ts` 和 `usePaintingResultSync.test.ts`: 覆盖重新打开或重新加载历史记录时回执的还原与刷新，包括文件引用未变和草稿有本地修改的情况。
- Regression — `usePaintingGeneration.test.ts`: 检查生成成功后的 PATCH 请求是否同时包含回执和输出文件。
- Regression — `PaintingService.test.ts`: 检查仅修改提示词后保存是否保留回执，以及迁移 `0057` 是否保留旧记录的文件引用并将请求尺寸留空。
