# Agent Note: 自定义参数归属模型

Status: implemented

[English](2026-12-05-model-owned-custom-parameters.md) | 中文

## Problem

助手的自定义参数会随助手进入每次请求。切换模型时，请求可能携带为上一模型或供应商配置的字段，其中也包括模型能力检查无法识别的自定义请求字段。

## Decision

每个可编辑的供应商模型拥有自己的自定义参数。AI SDK 请求构建器读取本轮选中的模型，切换到备用模型时也一样。调用级覆盖和最终的兼容性过滤保留原有优先级。

数据库迁移按已保存的供应商模型 ID 和参数名对有效助手的配置分组。助手列表中同名字段以最后一个值为准。各助手已配置的值在存储类型和值上一致时，迁入模型。迁入一致值后，迁移会从所有助手记录中移除旧字段。

## Alternatives considered

- 扩展兼容性过滤可以覆盖已知参数。供应商的自定义字段可能同名但含义不同。
- 按最近更新的助手解决冲突，会在未经用户选择的情况下把该值应用给其他助手。

## Consequences

使用同一个供应商模型构建的文本请求共享该模型的自定义值。存在冲突或缺少可编辑目标的值会在升级时清除。

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts`：检查 A → B → A 切换时的 HTTP 请求体，以及切换到备用模型时的采样隔离。
- Regression — `pnpm test:main src/main/data/db/__tests__/modelCustomParametersMigration.test.ts`：升级有历史数据的数据库，迁移一致值，清除助手的旧字段，并检查再次运行迁移时保留用户后续编辑。
