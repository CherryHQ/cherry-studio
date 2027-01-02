# Agent Note：子代理模型 key 统一为网关 id，旧拼写保留为只读别名

Status: implemented

[English](2027-01-01-pi-subagent-model-key-dedup.md) | 中文

## 问题

piDurable 宿主把子代理模型 key 拼成 `providerId + '/' + gatewayId`，而网关 id（`src/shared/utils/apiGateway.ts` 的 `formatGatewayModelId`）本身就以 `providerId:` 开头。于是写入 `cherry.subagent-origin` 的每个 key、模型在 `subagent({ model })` 里能看到的每个名字、以及界面上的 Requested-model 行，都重复出现了两次 provider，例如 `opencode/opencode:deepseek-v4.1-flash`。[#30956](https://github.com/CherryHQ/cherry-studio/pull/30956) 之后网关 id 已可完整解析，重复前缀纯属噪音。但用户磁盘上已有的旧拼写记录必须继续能恢复。

## 决策

子代理模型 key 的规范形式就是网关 id `providerId:apiModelId`。根 key 在 `src/main/ai/runtime/piDurable/DurableBackend.ts` 的宿主构造处由 `formatGatewayModelId` 生成，新生成的子代理 origin 只存这个形式。

已落盘的旧记录通过解析兼容，不做重写：

- `src/main/ai/runtime/piDurable/piBehaviorHost.ts` 的 `createPiBehaviorHost` 为根模型和每次目录检索发现的每个模型注册内存别名 `providerId/providerId:apiModelId` → 规范 key。根别名在宿主构建时就注册，因此该 provider 之后被停用，旧根 key 仍能解析。
- `configureChild` 在查模型、绑定之前先做别名归一，绑定和子线程记录都按规范形式落 key，所以从旧线程恢复后新生成的子代理落盘的是规范 key。续接已有子代理则窄一些：`decideContinue` 原样沿用最近一次运行记录的 `modelKey`，旧拼写子代理的续接记录会再次带上重复形式，这份记录照旧通过同一别名解析。重复拼写不会自行扩散——子代理内部再 spawn 会被拒绝，孙代理的 origin 根本不会写入。
- `src/main/ai/runtime/piDurable/piSubagentModelMatch.ts` 的 `matchPiSubagentModel` 把重复拼写保留为可检索名，模型参数引用旧 key 时能命中目录项并返回规范 key。这条路径必要：spawn 在检索阶段被拒绝时根本走不到 `configureChild` 的别名表。
- 两种形式都匹配不上的 key 会触发一次启用目录重新检索；若仍无法解析，宿主报 `Unknown subagent model` 并原样回显传入的 key。重新检索只是多给一次机会，不是免错降级。

## 考虑过的替代方案

- 升级时重写已存盘记录：不选。错误拼写只存在一个已发布世代、没有扩散途径，不值得在版本闸门背后写用户的会话数据；别名会随旧记录自然老化而失去意义。
- 直接放弃旧拼写的兼容：不选。用户已保存的线程恢复时会找不到记录的子代理模型。
- 保留重复 key：不选。重复在模型可见名字和界面上都碍眼，而网关 id 本来就是可解析形式。

## 后果

- 回退到去重之前的版本会破坏此后保存的线程：旧版本只认 `providerId/providerId:apiModelId`，遇到存盘的新规范 key 会报 `Unknown subagent model`。不为回退提供转换，作为已知回退限制接受。
- 别名只存在于内存。重复 key 世代产生的记录老化后，可直接删除这些别名注册。
- 别名形式假设 provider id 不含 `/`：若真有名为 `p/p` 的 provider、模型 `m`，其规范 key `p/p:m` 与 provider `p`、模型 `m` 的旧别名完全相同，无法区分。Cherry 的 provider id 不含 `/`，且 `formatGatewayModelId` 已对含 `:` 的 id 抛错。

## 验证

- 回归 — `pnpm vitest run src/main/ai/runtime/piDurable/piBehaviorHost.test.ts`：存盘的 `router/router:sonnet` 记录解析到绑定 `router::sonnet`；恢复出的子线程自身的当前模型记录上报规范 key `router:sonnet`（不再为它记录重复前缀）；按旧拼写做具名检索返回规范 key 且为精确匹配；根 provider 被停用后旧根 key 仍可恢复。
- 回归 — `pnpm vitest run src/main/ai/runtime/piDurable/piSubagentModelMatch.test.ts`：`openrouter/openrouter:anthropic/claude-sonnet-4.5` 精确命中；共享 provider 前缀的其他模型保持非精确。

`cherry.subagent-origin` 记录本身与续接流程归[后台子代理笔记](../feature/2026-10-14-agent-runtime-background-subagent.md)所有；该笔记中描述 key 形式的句子已按本决策更新。
