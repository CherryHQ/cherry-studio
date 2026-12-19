# Agent Note: 在智能体调用 `generate_image` 时使用参考图

Status: proposed

[English](2026-12-20-agent-generate-image-reference.md) | 中文

## 问题

在 [#24160](https://github.com/CherryHQ/cherry-studio/issues/24160) 中，用户希望直接编辑会话附图，省去在绘画页面重新上传的步骤。智能体运行时提供文件路径，部分还提供附件句柄。工具要求传入已生成图片的 `FileEntry` ID，只对支持编辑的模型暴露 `image_ids`，并将所有带图请求视为编辑。这会排除能在生成时使用参考图的模型。丢弃图片还可能把编辑变成一次收费的纯文生图请求。

## 提案

可重新配置的 `cherry-tools` MCP 服务器在注册时始终保留可选的 `image_ids`，即使尚未配置模型。工具描述应列出可用的引用方式，要求智能体在编辑时传入源图，失败时告知用户，禁止去掉图片重试。每次调用都重新读取当前模型、能力和数量上限。

在 AI SDK V3 下，`supportsImageInputs` 优先采用显式声明的 `inputCapabilities.files`，包括 false。未声明时，满足以下任一条件即可接受图片：`model.inputModalities` 包含图片、模型支持编辑，或 `modes.generate.maxInputImages` 为正数。请求带图但无法确认模型支持时，`validateImageInputs` 必须在读取文件或调用提供商前终止请求。返回 `paintings.input_images_not_supported` 对应的本地化消息（“尚未确认此模型支持参考图。”），并要求智能体请用户选择兼容的模型，禁止重试。

请求带图时，`resolveMode` 优先选择 `edit`，否则选择 `generate`，保留所选模式支持的参数。图片数量上限优先取 `modes.edit.maxInputImages`，其次取 `modes.generate.maxInputImages`。超限须明确报错。未声明上限时不限制为单图。若模型声明了模式，纯文本请求仍要求模型支持生成。

MCP 处理函数为每个引用提供会话上下文。发送任何图片前须完成整批请求的授权检查。

- 在 `listAgentSessionAttachments(sessionId)` 中匹配句柄或唯一显示名。重名时要求提供句柄或路径。
- 用 `realpath` 解析绝对路径和相对工作区的路径。仅允许与当前会话附件的真实路径完全相同的文件，或经 `isSameOrInside` 确认位于规范化后的 `workspacePath` 或 `agentDataPath` 内的文件。其他目标在读取内容前拒绝，错误信息不得泄露私有路径。
- 仅接受当前会话附件或本连接中为当前会话生成的图片的 `FileEntry` ID。记录成功生成的图片，供后续编辑。要求 MIME 类型为 `image/*`，按输入顺序将 base64 数据 URL 传入 `inputImages`。

保持渲染进程、绘画输入框、数据库、`packages/aiCore`、提供商传输格式和异步任务协议不变。不引入 SDK V4 的文件或蒙版能力探测，不修改 [#21458](https://github.com/CherryHQ/cherry-studio/pull/21458) 的分支。

## 考虑过的替代方案

- **1A.** 基于 main 的 V3 实现，沿用 #21458 的能力判据和翻译键。即使等到 V4，仍需解决会话引用解析问题。
- **2A.** 复用 `image_ids` 传递授权路径、句柄和 ID。新增字段需要定义优先级，允许任意查找文件会暴露无关文件。
- **3A.** MCP 保留可选字段，由处理函数校验。注册时隐藏字段可能导致切换模型后仍无法传图，也可能诱使智能体忽略源图。
- **4A.** 由智能体 MCP 解析附件。AI SDK 的 `PaintingTool.ts` 仅同步能力校验与明确报错。助手聊天如何通过消息协议提供句柄留待单独决策。

## 验收标准

- AC1 — 在智能体会话中拖入或粘贴图片并要求编辑时，通过附件路径或句柄均能以编辑模式传入原图字节，并在原会话返回编辑结果。（验证：单元测试和 Electron）
- AC2 — 对于 `doubao-seedream-5-0-pro` 这类仅支持生成且声明参考图上限的模型，请求以生成模式携带图片并保留 `imageResolution`。（验证：单元测试和 Electron）
- AC3 — 选择纯文生图模型时，用户收到本地化说明。两个工具均不读取图片内容、不调用提供商，智能体也不发起纯文生图重试。（验证：单元测试和 Electron）
- AC4 — 两个根目录之外且未附加的本地图片、通过路径穿越或符号链接指向该图片的引用，以及其他会话的 ID 均被拒绝。不得读取目标、泄露其路径或调用提供商。（验证：单元测试和 Electron）
- AC5 — 两个根目录内的图片和本会话先前生成的图片 ID 均可使用。重名歧义、非图片和超限输入在发送前报错。未声明上限时可按原顺序传入多图。（验证：单元测试）
- AC6 — 同一连接内从纯文生图模型切换到支持图片输入的模型再切回，每次切换后下一次调用立即生效，无需重连。模型支持的纯文本生成仍可使用。（验证：单元测试）
- AC7 — 缺少注册表模式时，仅声明图片输入模态即可使用参考图。显式文件能力为 false 时覆盖肯定信号，为 true 时即使没有其他信号也允许输入图片。（验证：单元测试）

## 风险

#21458 合入时需协调工具、能力判据和翻译键的重叠改动。大小写差异、符号链接和路径穿越可能使纯字符串路径检查失效。连接内记录的生成图片 ID 可能在重连后失效。旧模式定义可能保留上一个模型的数量上限。需更新 `cherryBuiltinTools.test.ts` 和 `generateImageTool.test.ts` 中的 MCP 模式断言，保留固定模型校验。实现阶段需为上述测试和 `PaintingTool.test.ts` 提供故障复现证据。文档检查无法证明智能体会遵守指令。Electron 场景及提供商行为尚未验证。
