# Agent Note: 可编辑 Pi Durable 智能体系统提示词的每个部分

Status: implemented

[English](2026-11-15-agent-prompt-sections.md) | 中文

## 问题

Pi Durable 智能体的系统提示词页面（`PiPromptField`）展示组装后的完整提示词，但只有智能体自己的指令可以编辑。Cherry 在其周围写入的指引（指令优先级、汇报产物、创建智能体与修改设置、引导设置、记忆、引用）都是只读的，用户想换个写法也无从修改。Cherry 助手这类内置智能体的指令框是空的，但运行时实际使用的是它的内置提示词，而且编辑之后也无法恢复到内置提示词。与其他运行时的提示词页面不同，这个页面没有 AI 优化。

## 决策

- 页面以智能体系统提示词开头，下面按运行时发送的顺序列出其他段落的名称。只有需要注意时才标注：用户改过的段落标"已修改"，在这里不能改的段落标"只读"。每个段落在自己的页面中打开，对话框标题显示段落名，在那里编辑或查看。
- **指引段落**（指令优先级、汇报产物、创建智能体与修改设置、引导设置、记忆、引用）可以编辑。编辑内容作为该智能体的覆盖文本保存在 `configuration.prompt_overrides` 中，以段落为键。被修改过的段落带有"已修改"标记。每个可编辑页面右上角都有还原图标，有修改时可用，点击会删除覆盖文本。
- 覆盖文本只替换运行时在当前设置下会生成的段落。某个设置让该段落不再生成时（例如没有启用任何检索工具时的引用段落），覆盖文本会保留，但不会发送。
- **智能体系统提示词段落**承载智能体的指令。没有自定义指令的内置智能体，在这里显示其内置提示词；编辑后保存为自定义指令，"恢复内置提示词"（段落右上角的还原图标）会清除它们，让内置提示词重新生效。
- 每个可编辑段落都提供 **AI 优化**，用默认模型只改写这一段；与现有的提示词润色一样，结果可以撤销。
- **身份段落**直接编辑 SOUL.md、USER.md 和 FACT.md：每个文件一个标签页，打开即可编辑，每个文件各自保留草稿，点保存才写入。该段落仍随这些文件更新；文件有未保存的修改时，点返回会先询问。
- **其他实时段落**（工作区指令、技能、工作区 system.md、回复语言）同样可以编辑。未修改时，页面注明由什么保持更新；修改后注明不再自动更新，还原图标会恢复为自动生成、持续更新的段落。
- 三个运行时共用提示词编辑器，覆盖文本对各自实际组装的 Cherry 段落生效。编辑器不展示 SDK 自有提示词或 MCP 服务说明。Claude Code 可以关闭 SDK 的内置系统提示词，同时保留 Cherry 和工作区指令。
- 预览接口改为返回每个段落的键、类型和生成文本，而不是指令前后的两段文本，这样页面可以按段落显示生成文本、覆盖文本和恢复操作。Token 估算按运行时的规则展开变量。从会话打开预览时，会话模型覆盖优先于当前选择的智能体模型。
- Pi Durable 在只读的 `<cwd>` 段落中发送当前会话的工作区路径，与 Pi 一致。从会话打开的预览使用该会话的工作区，从资源目录打开时使用最近会话或系统工作区。 [#25204](https://github.com/CherryHQ/cherry-studio/issues/25204)

## 备选方案

- 实时段落和回复语言保持只读（否决：用户希望每个段落都能自己措辞；编辑后的副本不再跟随数据或设置，所以页面会注明，并可用还原图标恢复为持续更新的段落）。
- 保存身份段落的编辑副本（否决：会冻结记忆；身份段落改为直接编辑文件本身）。
- 展示 SDK 自有提示词（否决：由运行时生成，其全文不属于编辑器的契约）。
- 对整个提示词做一次 AI 优化（否决：整体改写难以审阅，还会改到用户不想改的段落）。

## 验证

- AC1 — `src/renderer/components/resourceCatalog/dialogs/components/AgentPromptField.tsx`、`src/renderer/components/resourceCatalog/dialogs/components/__tests__/AgentPromptField.test.tsx` 和 `src/main/ai/runtime/agentPromptPreview.ts` 按运行时顺序列出提示词段落，提供独立编辑页、只读 `<cwd>` 和实时段落说明。
- AC2 — `src/shared/ai/agentForm.ts`、`src/shared/ai/__tests__/agentForm.test.ts`、`src/main/data/services/AgentService.ts`、`src/main/data/services/__tests__/AgentService.test.ts`、`src/main/ai/agents/prompt/buildAgentPrompt.ts` 和 `src/main/ai/agents/prompt/buildAgentPrompt.test.ts` 持久化 `configuration.prompt_overrides` 并在组装时生效。
- AC3 — `src/main/data/services/__tests__/AgentService.test.ts`、`src/shared/ai/__tests__/agentForm.test.ts` 和 `src/renderer/components/resourceCatalog/dialogs/components/__tests__/AgentPromptField.test.tsx` 验证还原操作删除覆盖并恢复生成文本。
- AC4 — `src/main/ai/agents/prompt/buildAgentPrompt.ts` 和 `src/main/ai/agents/prompt/buildAgentPrompt.test.ts` 不发送当前设置下未生成段落的覆盖文本。
- AC5 — `src/renderer/components/resourceCatalog/dialogs/components/AgentPromptField.tsx`、`src/renderer/components/resourceCatalog/dialogs/components/__tests__/AgentPromptField.test.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx` 展示内置提示词并支持恢复。
- AC6 — `src/renderer/components/resourceCatalog/dialogs/components/AgentPromptField.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/components/__tests__/AgentPromptField.test.tsx` 验证单段 AI 优化与撤销。
- AC7 — `src/main/ai/agents/prompt/buildAgentPrompt.ts`、`src/main/ai/runtime/claudeCode/agentSessionWarmup.ts` 和 `src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts` 在 Pi、Pi Durable 和 Claude Code 应用 Cherry 段落覆盖，保持 MCP 说明独立并支持关闭 Claude Code 原生提示词。
- AC8 — `src/renderer/i18n/locales/` 下的已发布渲染进程语言包包含全部段落标题、说明和操作文案。
- AC9 — 已在 PR #24567 及后续更新中交付（`src/renderer/components/resourceCatalog/dialogs/components/AgentPromptField.tsx` 与 `src/main/ai/agents/prompt/buildAgentPrompt.ts`）。
- AC10 — `src/renderer/components/resourceCatalog/dialogs/components/AgentPromptField.tsx` 和 `src/renderer/components/resourceCatalog/dialogs/components/__tests__/AgentPromptField.test.tsx` 验证直接编辑 `SOUL.md` / `USER.md` / `FACT.md`、显式保存及未保存返回确认。

## 后果

- 编辑过的实时段落（例如技能）不再跟随之后的数据变化；页面会注明这一点，还原图标可以恢复为持续更新的段落。

- 覆盖文本不会跟随生成文本之后的变化（例如新的工具名）；"已修改"标记和"恢复自动生成"让这一点可见且可恢复。
- 用户可能删掉智能体依赖的指引，例如如何汇报产物；这是用户明确的选择，该段落可以恢复。
