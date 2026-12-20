# Agent Note: 已保存的 XiuAI 端点遵循当前来源

Status: implemented

[English](2026-12-20-xiuai-endpoint-origin.md) | 中文

## Problem

切换默认协议或更改其主机后，已保存模型可能仍指向旧的 XiuAI 目录来源。手动选择和目录发现都会写入 `endpointTypes`。设置变更后，已有记录可能跳过重新发现。

## Decision

对 XiuAI 及其克隆，按 HTTP(S) 协议、主机名和端口比较端点配置与生效的默认地址。先采用同源、模型已声明且有独立配置的调用方偏好，再考虑同源的已保存首选项。两者都不适用时回退当前默认协议。缺少配置的对话适配器不能借用其他适配器的地址。

## Alternatives considered

刷新所有模型会覆盖手动选择。始终优先使用默认协议也会丢失同源偏好。只检查目录会遗漏已有记录。

## Consequences

路径不同或显式写出默认端口时保留原选择。异源手选端点和自动发现的端点一样失去优先级。回退不更新已保存的能力，也不证明模型支持该协议。生效的基址缺失或无效时停止解析。

## Verification

- Regression — `src/main/ai/provider/__tests__/listModels.test.ts` 对照已保存和重新发现的路由，并在每次换源后捕获 SDK 请求的 URL。
