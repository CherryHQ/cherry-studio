# Agent Note: 同宿端点主机继承

Status: implemented

[English](2026-12-15-co-hosted-endpoint-host-inheritance.md) | 中文

## Problem

24 个内置预设为主要聊天端点与一个或多个同级端点声明了完全相同的 `baseUrl`（例如 dashscope 的 `openai-chat-completions` + `openai-responses`）。供应商 Host 编辑器只写入主要端点，增量裁剪会丢弃与预设相同的同级端点，因此用户对主要主机名的覆盖（Token Plan、代理、局域网 IP、自定义端口）从不会持久化到同级端点。读取时合并随后为同级端点复活预设主机名，Responses 优先模型（`endpointTypes[0] === openai-responses`）于是把请求和凭据发往错误的域名，并以 401 失败（issue #27221；与 #22861 同属端点解析类别）。

## Decision

- 在 `getCoHostedSiblingEndpoints`（`src/shared/utils/provider.ts`）中识别同宿同级端点：规范化 `baseUrl`（去首尾空格、忽略末尾斜杠）与有效主要端点预设主机名相同的预设端点。
- 在 `ProviderRegistryService.mergeEndpointConfigs` 中读取时继承：没有显式行 `baseUrl` 的同宿同级端点使用行的主要端点覆盖值，包括仅 dialect 的行。主机名不同的端点（例如 dashscope 的 `anthropic-messages`）永不继承。
- 在 `ProviderService.projectEndpointConfigOverrides` 中写入时裁剪：丢弃与主要端点相同的回显值和过期继承值（传入同级端点等于已存储的主要端点），使下一次主要端点编辑或重置不会被冻结进行；保留显式分叉的同级端点（已存储的同级覆盖存在，或传入值与当前及已存储的主要端点均不同）。
- 将有效的 `defaultChatEndpoint` 透传到合并与裁剪调用方（`rowToRuntimeProvider`、`rowToReasoningProviderContext`、`create`、`update`）。

## Alternatives considered

- 删除预设中的同级端点 `baseUrl`：否决——直接 `Boolean(provider.endpointConfigs?.[ep]?.baseUrl)` 调用方（`src/shared/cliConfig/resolvers.ts`、`src/renderer/services/cliConfig/modelSupport.ts`、`src/main/services/OpenClawService.ts`、`src/main/services/deepSeekHarness/config.ts`）依赖其存在。
- 在 `resolveEffectiveEndpoint`/`getBaseUrl` 中请求时回退到 `defaultChatEndpoint`：否决——会掩盖显式分叉的同级主机名，并改变所有供应商的路由语义。
- 仅在渲染层 Host 编辑器中传播主要端点 URL：否决——会在下一次写入时把继承 URL 冻结进行，破坏增量契约。

## Consequences

不新增数据库迁移或目录重新生成；过期种子行由读取时继承覆盖。显式分叉的同级主机名在主要端点编辑后保留；重置时同级端点恢复为预设值。未改动预设 `src/providers/*.ts`，因此 `data/*.json` 保持不变。

## Verification

- Regression — `src/main/data/services/__tests__/ProviderService.coHosted.test.ts`（6 个测试）：继承、分叉保留、过期值丢弃、显式值在编辑后保留、重置恢复、仅 dialect 行继承。
- Regression — `src/shared/utils/__tests__/providerCoHosted.test.ts`（3 个测试）：分组、末尾斜杠、空值用例。
- Regression — `ProviderService.readMerge.test.ts`（30 个测试）、`ProviderRegistryService.test.ts`、`endpoint.test.ts`、`provider.test.ts`、`providerTopology.test.ts`：既有合并与路由行为不变。
- Regression — `tsc --noEmit -p tsconfig.json` 通过；相关文件的 `oxlint` 通过。
