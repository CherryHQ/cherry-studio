# Agent Note: 在 DeepSeek Harness 连接中即时切换网关模型

Status: implemented

[English](2026-11-23-dsh-gateway-catalog.md) | 中文

## Problem

Cherry 过去只在新的 DeepSeek Harness ACP 进程里注册 CodeMate 当前选中的网关模型。Harness 在恢复时会解析原生会话中记录的模型。切换模型会让旧模型从进程目录中消失，即使网关仍然可以调用它。

## Decision

使用网关现有的可用模型列表构建 ACP 目录。当前选中的模型继续作为启动默认值，凭据仍只授权该模型。将模型元数据转换成 Harness 接受的字段。若所选模型已在进程目录中，则在两轮之间通过 ACP 切换。ACP 确认后更新单模型授权，两步都完成才允许发送提示词。任一步无法确认时关闭连接。

## Alternatives considered

- 根据报错中的模型重试会让首次恢复失败，还需要再启动一个进程。
- 为凭据授权整个目录会改变进程可调用的模型范围。

## Consequences

在已注册的模型间切换会保留进程、原生会话和历史。如果当前连接的目录缺少目标模型，则需要启动新进程。如果旧模型已从可用目录移除，原生会话仍可能需要 Harness 提供恢复支持。

## Verification

- Regression — `DeepSeekHarnessService.test.ts` 验证可用的旧模型仍保留在覆盖配置中、元数据符合 Harness 的格式，且凭据只授权当前选中的模型。
- Regression — `connections.test.ts` 和 `ApiGatewayService.test.ts` 覆盖轮次边界、凭据隔离、撤销和授权更新失败。
- Regression — macOS 上的原生 DSH `0.2.2-rc.5` 通过同一个 ACP 进程将第二次请求发给新模型，请求仍包含第一轮回复。
