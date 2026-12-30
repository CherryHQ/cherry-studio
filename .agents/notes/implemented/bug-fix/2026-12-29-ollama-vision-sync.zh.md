# Agent Note: 同步模型时刷新已保存的 Ollama 标签的视觉能力

Status: implemented

[English](2026-12-29-ollama-vision-sync.md) | 中文

## Problem

Ollama 可以替换同一标签指向的模型。同步界面会显示新发现的视觉能力，但已有标签会跳过创建，重载后仍沿用原来的纯文本配置。

## Decision

模型管理抽屉通过现有服务商模型对账请求的可选字段 `ollamaVisionIds` 发送已确认支持视觉输入的模型 ID。主进程在写事务中读取服务商和当前模型记录，只给 ID 匹配且用户未明确选择输入模态的自定义 Ollama 模型补充图像识别能力。用户明确保存的空列表也属于显式选择。

## Alternatives considered

用渲染进程的能力列表覆盖数据库，可能会丢失用户在模型发现期间做的修改。渲染进程也无法区分用户主动关闭输入模态和历史默认值。重建记录则可能丢失其他设置。

## Consequences

同步可以在不增删模型的情况下补充视觉能力。重复同步不会重复添加，也不更改预设模型。检查失败可能导致服务商漏报视觉能力，因此同步不会移除这项能力。用户把标签换回纯文本模型后，可以手动关闭图像输入。

## Verification

- Regression — `useProviderModelPullReconcile.test.ts` 验证同步只上报视觉模型 ID，避免写回旧的能力列表。
- Regression — `models.test.ts` 验证处理器会拒绝其他服务商的 ID。
- Regression — `ModelService.test.ts` 通过 SQLite 验证能力持久化、重复同步、显式关闭、预设保护和服务商隔离。
