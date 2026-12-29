# Agent Note：Agent 请求中历史工具图片的字节预算

Status: implemented

[English](2026-12-08-agent-image-history-budget.md) | 中文

## Problem

Agent 会话中返回图片的工具结果（pi-durable 的 `read`、Codex 的 `view_image`、MCP 截图）会一直留在 transcript 里，之后每一次模型请求都会以内联 base64 的形式重新发送。内部 Agent 请求经 `prepareGatewayMessage` 转发到上游，带 `contextOwner: 'caller'`，Cherry 对图片数量和字节都没有任何上限。pi 已经把单张 `read` 图片的 base64 长度限制在 4.5 MiB 以内，所以问题出在多张图片的累积，而不是某一张太大：大约读 7 次就会超过 Cherry Cloud 32 MiB 的请求体上限。此后会话里的每次请求都返回 400，换任何模型都一样，只能新开会话（#27011；相关 #21667、#22909）。上游上限更小时会更早失败。Radeon Cloud 对超过 5 MiB 的请求体返回 413。一份用户报告里，Codex 会话用 `view_image` 读了一张生成的 PNG，请求体一下多了约 4.8 MB，停在 7.7 MB 后再也发不出去。这样一张图自己就接近上限，而当前轮的图片又永远不会被省略。

## Decision

- 预算按上游的请求体上限计算（`upstreamBodyLimit`）：Radeon Cloud 及从它的预设派生的提供商为 5 MiB，其余为 32 MiB。三个阈值分别是上限的 5/8（超过即省略）、3/8（最多保留）和 1/8（步长），32 MiB 时就是 20、12、4 MiB。
- 预算计算之前，`compactInlineImages` 会把大于上限 1/8 的内联图片按原像素尺寸重新编码为 JPEG，当前轮也包括在内。尺寸不变，computer use 的点击坐标就仍然有效。只有 JPEG 更小时才替换；无法解码的图片原样发送；一个以 data URL 哈希为键的小缓存避免每轮重复编码同一张历史图片。输出是确定的，所以 prompt 缓存前缀不受影响。
- `src/main/features/apiGateway/utils/imageHistoryBudget.ts` 按线上长度统计内联 `data:` 图片。总量超过省略阈值时，从最老的图片开始替换为文本占位，直到剩余不超过保留上限。每张工具结果图片前的锚点文本保留，模型仍能知道被省略的图片来自哪次调用。当前轮的图片永远不会被省略。当前轮指最后一条 assistant 消息之后的所有消息：最新的工具结果，加上紧跟其后的 Claude Code 运行时提醒（Chat Completions 会把这些提醒当作末尾的 user 消息）。如果历史以 assistant 消息结尾，当前轮就是最后一条 user 消息。预算在网关追加合成的 continuation 消息之前计算，所以这条消息抢不走这项保护。
- 需要省略的字节数按步长向上取整。历史增长时，只有总量跨过一个步长，分界点才会后移，所以大多数轮次的 prompt 缓存前缀都能保留。
- `prepareGatewayMessage` 只对内部请求（`isInternalRequest`）应用这个预算。修改的只是本次请求的副本，保存的 transcript 和 UI 中的图片全部保留。外部 API 客户端的请求原样透传。
- pi 注册网关模型时设置 `inputLimits.images.resize`：每张图 base64 不超过 1.5 MiB（`PI_TOOL_IMAGE_RESIZE`）。只有 `read` 使用这个上限，文件图片的体积约为原来 4.5 MiB 上限的三分之一。不安装原生的 `fit-images` 扩展：computer use 的点击坐标以截图原始像素为准，按字节上限压缩截图会把它缩小（一张 1600×1600 的 PNG 被缩成 1200×1200），而观察结果和点击转发仍按原尺寸。所以 MCP 和 computer use 截图保持原始几何尺寸，只由网关预算约束。

## Alternatives considered

- **缩小超大图片，而不是重新编码**：图片变小更容易放下，但会改变 computer use 点击所依赖的像素坐标系。同尺寸 JPEG 能把照片类 PNG 缩小好几倍，而且不移动任何坐标。
- **从上游的 413 学习上限**：不需要维护表，但第一次超限的请求仍会失败，学到的值还得按提供商持久化。已知上限能在第一次超限之前生效。
- **用 `fit-images` 压缩所有工具图片**：能在入口限制 MCP 和 codemode 图片，但会改变 computer use 截图的像素坐标系，而点击坐标依赖它。要这样做，得先按每次观察把动作坐标映射回原尺寸。

- **只保留最近 N 轮的图片**：轮数和字节数不对应。一轮可能只有 1 张图，也可能有 10 张，固定的 N 要么删得太多，要么仍会超限。
- **每次请求重新计算分界点、不取整**：几乎每个带图片的轮次都会让被省略的前缀移动，每次都会让提供商的 prompt 缓存失效。
- **只在 pi 内部限制（`preparePiReplay` 或 `beforeRequest` hook）**：覆盖不到同样经过网关的 Codex 等其他运行时。网关是唯一能在协议转换之后看到所有内部 Agent 请求的位置。
- **直接改写保存的历史**：会丢掉用户仍能看到、能重新打开的图片，而且无法撤销。

## Consequences

一旦超出预算，模型看到的是占位文本而不是最老的图片，仍需要时得重新读取来源，或请用户再发一次。Claude Code 会在自己的 CLI 内部拦下超过 32 MB 的请求，请求到不了网关（#22524），所以这个预算对那种情况无效。目前只有 Radeon Cloud 有已知的更小上限，其他上游一律按 32 MiB 处理，遇到别的小上限仍需在 `upstreamBodyLimit` 中补充。重新编码的图片会丢失 PNG 透明通道（铺白底）和精确像素值。PDF 等非图片文件不计入预算。

## Verification

- 回归：`pnpm test:main src/main/features/apiGateway/utils/__tests__/imageHistoryBudget.test.ts`，9 个测试通过。故障注入：把函数改成空操作（即修复前的行为）时，超限测试和步长测试失败；去掉当前轮保护时，当前轮测试失败；去掉步长取整时，缓存前缀测试失败。把 Radeon Cloud 映射为 32 MiB 时，上限测试和 Radeon Cloud 会话测试失败，后者重放两张 1.6 MiB 图片和一张约 5 MiB 的照片类 PNG。把 `compactInlineImages` 改成空操作时，同尺寸 JPEG 测试和 Radeon Cloud 会话测试失败。
- 回归：`pnpm test:main src/main/utils/__tests__/image.test.ts`，`reencodeAsJpeg` 保持尺寸，把透明区域铺成白色，并把 EXIF 方向直接应用到像素上，因为输出的 JPEG 不带元数据。去掉铺白底或自动旋转时测试失败。
- 回归：`pnpm test:main src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts`，注册的模型经 pi 的 `imageLimits` 解析为 `PI_TOOL_IMAGE_RESIZE`。去掉 `inputLimits` 时测试失败。
- 回归：`durableDesktop.test.ts` 把一张超过 1.5 MiB 的 1600×1600 自动化截图交给已安装的 `afterTool` hook，输出与输入完全一致。装上 `fit-images` 后图片被改写，测试失败。
- 回归：`anthropicAgent.integration.test.ts` 发送 6 张约 3.7 MiB 的本轮附件，后面跟一条只有文本的 assistant 消息。6 张图都随合成的 continuation 一起到达上游。只保护最后一条 assistant 消息之后的内容时测试失败。
- 回归：`anthropicAgent.integration.test.ts` 通过 `processMessage` 向一个记录请求体的 Anthropic 上游发送 6 张可解码、低于重新编码阈值的约 3.7 MiB 工具图片。内部请求保留 2 张图、4 条占位文本；外部请求 6 张全部保留。一张约 4.8 MiB 的工具 PNG 在内部请求中以 JPEG 到达，在外部请求中仍是 PNG；关闭重新编码时内部用例失败。
- 回归：同一文件向 Chat Completions 上游发送 6 张约 3.7 MiB 的当前工具图片，后面跟一条 Claude Code 运行时提醒，6 张都到达。只保护最后一条 user 消息（即那条提醒）时测试失败。
- 调用方：`gatewayModelBinding`、`durableDesktop`、`durableMcp`、内部 Anthropic Agent 网关集成测试、`objectStream.startup`、`agentContinuation.serialization` 测试均通过。
