---
description: 提供商与模型参考文档入口，涵盖预设注册表及其与用户数据的合并机制
sources:
  - packages/provider-registry
  - src/main/data/services/ProviderRegistryService.ts
---

# 提供商与模型参考

[English](README.md) | 中文

Cherry Studio 定义 AI 提供商与模型的方式：预设注册表数据随 `packages/provider-registry` 分发，通过 seeder 写入 SQLite，并在运行时与用户配置合并。

## 不变量

- `INV-PROVIDER-MODEL-01` — `@cherrystudio/provider-registry` 内置可离线使用的自包含目录，保留模型参数规模与提供商 API 别名而不篡改线协议请求 ID，并在快照切换时保持各视图彼此隔离。（执行保障：`packages/provider-registry/src/__tests__/registry.test.ts`、`packages/provider-registry/src/__tests__/normalize.test.ts`）
- `INV-PROVIDER-MODEL-02` — `ProviderService` 在读取时合并注册表拥有的提供商事实，同时保留用户自有的覆盖项（例如 `baseUrl` 以及显式自定义来源标记，即使未来注册表条目复用了同一提供商 ID）。（执行保障：`src/main/data/services/__tests__/ProviderService.readMerge.test.ts`）
- `INV-PROVIDER-MODEL-03` — `ProviderRegistryService` 解析权威目录控制项、上下文窗口上限与按 offer 覆盖的定价信息，防止不兼容的基础模型费率或货币单位跨 offer 泄漏。（执行保障：`src/main/data/services/__tests__/ProviderRegistryService.test.ts`）

| 文档 | 用途 |
| --- | --- |
| [提供商与模型注册表系统](./provider-registry.md) | 预设提供商/模型数据的加载、规范化、初始化写入与用户数据合并机制 |
