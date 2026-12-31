---
description: 提供商与模型参考文档入口，涵盖预设注册表及其与用户数据的合并机制
sources:
  - packages/provider-registry
  - src/main/data/services/ProviderRegistryService.ts
---

# 提供商与模型参考

[English](README.md) | 中文

Cherry Studio 定义 AI 提供商与模型的方式：预设注册表数据随 `packages/provider-registry` 分发，通过 seeder 写入 SQLite，并在运行时与用户配置合并。

## 所有权与防腐层（Ownership & ACL）

- **内置目录包（`packages/provider-registry`）**：拥有预设 JSON 目录数据（`models.json`、`providers.json`、`provider-models.json`、`local-models.json`、`local-runtimes.json`）、Zod Schema、`RegistryLoader`（惰性加载、O(1) 索引、30 秒空闲过期）、合并辅助函数（`mergePresetModel`、`applyUserOverlay`、`createCustomModel`）与 `normalizeModelId`。
- **注册表与读时合并服务（`src/main/data/services/ProviderRegistryService.ts`、`ProviderService.ts`、`ModelService.ts`）**：在读取时解析权威目录控制项、端点配置、上下文窗口上限与按 offer 覆盖的定价，仅叠加 `user_provider` 与 `user_model` 中非空的用户增量。
- **仅插入预设初始化（`src/main/data/db/seeding/seeders/presetProviderSeeder.ts`）**：向 `user_provider` 写入新增预设提供商的身份、初始用户显示名与鉴权壳，绝不物化由注册表拥有的连接配置。
- **仅主进程推理配置与 CherryIN 同步（`src/main/services/CherryInModelSyncService.ts`、`src/main/data/api/handlers/providers.ts`、`models.ts`）**：将 `reasoningFormat` 线协议配置严格留在主进程（仅向渲染进程投影 `selectableEfforts`），并通过 `ModelService` 原子提交权威的 CherryIN 端点刷新。

## 不变量

- `INV-PROVIDER-MODEL-01` — `@cherrystudio/provider-registry` 内置可离线使用的自包含目录，保留模型参数规模与提供商 API 别名而不篡改线协议请求 ID，并在快照切换时保持各视图彼此隔离。（执行保障：`packages/provider-registry/src/__tests__/registry.test.ts`、`packages/provider-registry/src/__tests__/normalize.test.ts`）
- `INV-PROVIDER-MODEL-02` — `ProviderService` 在读取时合并注册表拥有的提供商事实，同时保留用户自有的覆盖项（例如 `baseUrl` 以及显式自定义来源标记，即使未来注册表条目复用了同一提供商 ID）。（执行保障：`src/main/data/services/__tests__/ProviderService.readMerge.test.ts`）
- `INV-PROVIDER-MODEL-03` — `ProviderRegistryService` 解析权威目录控制项、上下文窗口上限与按 offer 覆盖的定价信息，防止不兼容的基础模型费率或货币单位跨 offer 泄漏。（执行保障：`src/main/data/services/__tests__/ProviderRegistryService.test.ts`）

## 已废弃与反模式（Deprecated & Anti-patterns）

- **将注册表拥有的事实持久化为 SQLite 行快照**：绝不可将注册表专用字段（`adapterFamily`、`modelsApiUrls`、`reasoningFormat` 或与基线一致的预设默认值）固化写入 `user_provider` 或 `user_model`，否则目录更新会失效并被迫引入数据回填。
- **允许提供商 SDK 模型列表覆盖策划好的注册表数据**：SDK 仅提供模型 ID；能力、定价与元数据必须源自注册表，除非用户显式覆盖。
- **跨 offer 泄漏基础模型定价或货币单位**：当某 offer 将输入/输出价格置零或变更计价币种时，绝不可继承基础模型的缓存费率或阶梯价，且有效输入上限不得超过该 offer 的上下文窗口。
- **在规范化时篡改线协议模型 ID 或删除标准预设提供商**：`normalizeModelId` 仅用于回退查找（不得改写面向提供商的 API 模型 ID），且标准预设提供商不可被用户删除。

## 文档

| 文档 | 用途 |
| --- | --- |
| [提供商与模型注册表系统](./provider-registry.md) | 预设提供商/模型数据的加载、规范化、初始化写入与用户数据合并机制 |
