# Agent Note: 网关模型可读名称及旧版别名

Status: implemented

[English](2026-12-16-gateway-readable-model-names.md) | 中文

## 问题

手动添加的服务商使用 UUID 作为 id，网关因此展示不透明地址（`fae1d752-…:Qwen3-32B`，见 #21479）。第三方 OpenAI 兼容客户端只渲染 wire `id`，用户只能逐个试 UUID，且与内置短 id 风格不一致（见 #27432）。机器 hostname 不得出现在客户端可见标识符中。

## 决策

`GET /v1/models` 与网关面板展示人类可读地址 `providerSlug:apiModelId`：

- 稳定的 registry id 原样通过（`openai:gpt-4o`），内置地址永不变化。
- 不透明 UUID（手动添加）服务商解析为 slug 化名称、保留分隔符 `~` 与去掉连字符的完整归属 id（`Work Provider` → `work-provider~fae1d7524c88412092424968c74847b2:Qwen3-32B`）。Slug 化保留 Unicode 字母与数字，因此中文服务商名称仍可读（`本地工作室~<id>:Qwen3-32B`），不会把所有非拉丁名称塌缩为同一泛用分段 `provider~<id>`。完整 id 后缀对每个服务商唯一，可读 slug 之间不会冲突。
- `~` 是保留命名空间：服务商创建（API schema 与 `ProviderService.create`）拒绝包含 `~` 的 id，后续创建的服务商永远无法把已公布的可读 slug 认领为自己的原始 id。分配与匹配均为大小写敏感（仅大小写不同的服务商 id 是不同记录），原始 id 优先于生成的 slug，且任何已分配或旧版分段都不会等于另一服务商的原始 id：在恢复的旧数据库中若原始 id 与 UUID 服务商当前本应生成的 slug 相同，该生成 slug 在分配中加后缀，原始地址仍精确解析到其归属（与可读 slug 出现前一致）；解析器对含 `~` 的分段仅经 slug 映射解析（永不精确查找，原始 id 认领者永不会赢得映射未分配给它的分段）。原始 id 的优先权是无条件的：无论归属服务商是否改名，恢复的原始 id 始终保留其确切分段，因此其旧版与目录地址在改名后都不会易主（曾按模式把归属服务商的旧分段保留给归属方、让原始 id 服务商加后缀的做法，会把它加后缀到归属方此前公布的变体上并互换两个已保存地址，故不采用）。可读分段仅在某服务商当前仍分配它时才解析（`~` 分段在目录与解析器共享的 slug 映射中，DeepSeek Harness 选择器同理）。改名释放某个分段后，它停止解析并以 400 失败，而不是根据分段的完整 id 后缀猜测归属：未分配分段的归属无法从当前服务商集合恢复，因为改名前保存的可读地址（包括改名释放的碰撞加后缀变体，如 `<base>-2`）与已删除的恢复服务商自身的原始地址不可区分——基底认领者仍在时也是如此——按后缀猜测可能把已删除服务商已保存的地址静默切换到后缀归属方。已删除认领者的情形同样限定：已删除认领者已保存的地址仅在没有存活服务商嗣后分配该分段时才失败关闭。删除恢复出的原始 id 认领者可能释放一个（基底 `work~<id>` 或加后缀变体 `work~<id>-2`）存活 UUID 服务商的下一个分配候选分段，该服务商随即分配它：例如原始 id 认领者同时占据 `work~<id>` 与 `work~<id>-2` 时，`Work` 归属方公布的是 `work~<id>-3`，删除 `-2` 认领者后它改为分配 `work~<id>-2`，已删除认领者已保存的地址此后路由到归属方，归属方此前公布的 `-3` 变体则停止解析；若被删除认领者的分段无存活服务商分配（例如 `Studio` 归属方的加后缀认领者 `work~<id>-2`），该分段保持未分配，其已保存地址失败关闭。这一分配后果仅限恢复出的旧版（预校验）数据库——新服务商 id 创建时拒绝 `~`，普通创建不会产生此类认领者。客户端应重新复制当前目录地址，或使用对改名不变的旧版原始 id 地址。
- 长生命周期的 DeepSeek Harness 会话在内部以旧版形式寻址模型（启动目标、凭据范围、经目录 `legacyId` 写入的补丁目录、live 切换目标），从不用可读 slug：服务商改名不会使运行中的会话失效，也不会破坏 live 切换的精确匹配。可读 slug 仍是外部 `/v1/models` 的拼写；其他内部消费者本就使用旧版形式。
- 目录与解析器通过窄投影（仅 id/名称/preset）使用同一全量服务商集合（含已禁用）构建 slug 映射，每请求不再水合全部服务商。
- 旧版不透明 `providerId:apiModelId` 地址作为别名永久可路由；`resolveGatewayModelAddress` 接受两种分段并始终解析到真实服务商记录。响应对象回显客户端请求的分段（可读或旧版）加规范模型 id。
- 生成的服务商 slug 永不包含 `:` 或 `@`（稳定的 registry id 原样通过；原生模型 id 在第一个 `:` 之后保留其自身标点），hostname 永不出现在 id 中。`api_gateway.models` 额外暴露 `legacyId`（相同时省略），以便 UI 仍能通过之前复制的 id 找到模型。
- 部分继承“Agent connections through the API gateway”（2026-11-20-gateway-agent-connections）：该笔记曾否决模型别名，UUID 不透明证据（#21479、#27432）使其重新权衡。

## 备选方案

逐模型用户自定义显示名已推迟：它需要 schema 与迁移，而服务商 slug 已解决报告的不透明问题。`provider/model` 的 `/` 分隔形式被否决，因为 `/` 已出现在 apiModelId 中（Fireworks、Antigravity 路径），且各方言都按首个 `:` 切分地址。按服务商持久化 slug 已推迟：保留分隔符命名空间（创建服务商时强制）使确定性 slug 无需迁移即不可认领。DeepSeek Harness 网关目标与其补丁目录使用旧版地址（而非可读 slug），保证 live 切换精确匹配且运行中的会话在服务商改名后仍有效；其余内部与文件型消费者同样写旧版地址，该地址依然有效。

## 后果

服务商改名会改变新公布可读 id 的名称前缀；改名前复制的可读地址不再解析，以 400 失败关闭——客户端应重新复制当前目录地址，旧版原始 id 地址继续永久有效，是持久化时对改名不变的形式。已删除的恢复认领者已保存的地址同样仅在其分段在删除后仍未分配时失败关闭；当被释放的分段（基底或加后缀变体）是某个存活 UUID 服务商的下一个分配候选时，该服务商分配它，已删除认领者已保存的地址此后路由到该服务商，范围如上文决策所述。内置地址与之前字节一致。模型 id 不暴露 hostname；hostname 仅保留在配对/LAN 负载中。

## 验证

- AC1 — `src/main/features/apiGateway/utils/__tests__/models.test.ts`（`#27432` 用例）：UUID 服务商展示为 `mlx-serve~fae1d7524c88412092424968c74847b2:Qwen3-32B` 且 `legacyId` 为 `<uuid>:Qwen3-32B`；两种形式解析到同一模型；恢复的服务商原始 id 与本应生成的可读 slug 相同时，原始地址仍归其精确归属、生成 slug 加后缀，两者均可在目录与解析阶段访问，slug 映射未认领且无完整 UUID 归属后缀的 `~` 分段被拒绝而非精确匹配认领者原始 id；服务商改名前已保存的可读地址以 400 失败关闭，当前可读拼写与旧版原始 id 地址仍可路由，包括带恢复认领者的改名回放（认领者原始 id 等于归属方本应生成的 slug 时，认领者的确切分段在改名后仍归原归属，归属方被释放的加后缀变体被拒绝）、恢复原始 id 的非 slug 化前缀仅形似归属后缀时，以及改名服务商的 id 仅大小写不同于同胞服务商时；已删除的加后缀认领者的已保存地址在其分段仍未分配时被拒绝（基底认领者仍在、后缀归属方为从未分配过该变体的 `Studio` 时也是如此），而不是切换到后缀归属方；当 `Work` 归属方存活时删除 `work~<id>-2` 认领者，该被释放分段分配给归属方（其原 `-3` 变体此后被拒绝），锁定了以分段是否仍未分配为条件的删除保证；所有公布的服务商分段均不含 `@`，而含 `@` 的原生模型 id（例如 `claude-fable-5@default`）原样保留并可往返解析。中文命名的 UUID 服务商以可读名称展示（`本地工作室~<id>:Qwen3-32B`、`云端工作室~<id>:Qwen3-32B`）且各自解析到自身服务商；`anthropicAgent.integration.test.ts` 经生产网关管线端到端覆盖发现的中文可读 id（Anthropic 分发到该服务商上游端点并使用规范 apiModelId，响应回显所发现的地址）；`gatewayReadableAlias.aimock.integration.test.ts` 经 `setupAiPipeline` 在真实环回 HTTP 上覆盖公开应用往返（通过真实 `GET /v1/models` 路由发现可读 id、经 `POST /v1/chat/completions` 分发到归属方上游端点且线上使用规范 apiModelId、OpenAI 响应回显所发现的 id）。DeepSeek Harness 的 UUID 服务商启动用例锁定了原生模型、凭据范围与补丁目录统一采用改名不变的旧版地址；渲染层选择器用例识别当前可读 slug 与旧版会话分段，包括改名后仍能识别旧版形式。
- AC2 — `src/shared/utils/__tests__/apiGateway.test.ts`（slug 用例）：UUID 识别、slug 安全性（不含 `:`/`@`）、保留 Unicode 的 slug 化（中文与带重音字母名称仍可读且互不相同）、稳定 id 原样通过、完整归属后缀绑定、可读分段识别、后续服务商认领 slug 与新增排序靠前兄弟时 slug 不移动、首个冒号解析。`providers` schema 用例拒绝新服务商 id 中的 `~`；`ProviderService.create` 用例在服务边界拒绝并覆盖 `listProviderIdentities`。
- 回归 — `routes.integration.test.ts` + `ApiGatewayService.test.ts` + `proxyStream.parse.test.ts` + `anthropicAgent.integration.test.ts`：211 项通过；`models.test.ts` + `anthropicAgent.integration.test.ts` + 共享 `apiGateway.test.ts`：122 项通过。`typecheck:node`：干净。
- `pnpm docs:check`、双语配对记录以及相关文件的 `oxlint`/`oxfmt`：干净。未运行 Electron smoke（见 PR 说明的缺口）。
