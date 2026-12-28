# Agent Note: Agent 会话的 MCP Skills 客户端

Status: implemented

[English](2026-10-21-mcp-skills-client.md) | 中文

## 问题

Cherry 可以连接 MCP 服务，但无法发现和读取 Skills 扩展提供的工作流。把远端文件复制到本地技能目录会丢失来源，也会提前获取附件。把一次读取视为持续激活，则会引入与获取指令无关的会话状态和审批策略。

本提案通过现有内置 skills 服务，在 Claude Code 和 Pi 中消费 `io.modelcontextprotocol/skills`。向外部客户端提供本地技能、修改市场安装流程，以及 Assistant 聊天均不在范围内。

## 决策

### 协议边界

采用[稳定版上游规范](https://github.com/modelcontextprotocol/ext-skills/blob/c1aa87e4c381c82b99aa37471d0eae4ab50f9985/specification/stable/skills.mdx)，目标协议为 `2026-07-28`。复用官方 SDK `SkillsClient` 的能力检测与直接查询，以及 core 的 Schema 和限制。保留宿主分页，因为 SDK 的完整列表方法遇到循环游标会静默返回部分结果。旧版和未声明能力的服务保持原有行为，不发送扩展请求。

验证清单、名称、URI 根目录、资源范围和唯一性，支持规范规定的 512 个文件与 16 MiB 边界。保留未知 frontmatter 字段。对 `resources: "dynamic"` 给出可见的不支持说明。列表不必穷举全部技能，已知 URI 仍可直接寻址。

### 职责与使用流程

现有 `McpRuntimeService` 负责连接、取消、超时和配置校验；`McpCatalogService` 提供元数据。内置 skills 服务负责单次请求内的加载和文件校验。不再保留独立 Skill 服务、会话激活表、版本固定、已验证内容缓存、审批凭据、来源记录或历史消息扫描。会话标识只作为普通工具调用上下文，供现有 MCP 交互宿主使用。

输入框只列出 Agent 已选且启用的服务所提供的元数据，并标明服务和 URI。身份为 `(serverId, skillUri)`；本地技能、重复名称和不同服务的相同 URI 保持独立。选择条目只插入使用请求，不读取文件或执行安装。

暴露 `list_mcp_skills`、`load_mcp_skill` 和 `read_mcp_skill_file`。初始提示无需列出技能。加载时一起获取当前清单和已验证的 `SKILL.md`，包含完整文件目录。附件仅在需要时获取。文件读取接受服务、技能和资源 URI，获取当前清单，无需预先加载。重复调用读取当前远端数据，不使用会话固定版本。

### 完整性与普通工具策略

所有文件都通过其来源 MCP 连接获取，不直接访问 HTTP 或文件系统。在请求字节前验证资源范围和清单成员身份。只接受请求的单个资源，校验字节长度和 SHA-256；入口文件 YAML 必须与所有声明的 frontmatter 字段一致。每次调用都按本次获取的清单校验。无需拦截通用资源读取，也无需跨调用失效管理。

复用现有工具策略和审批卡片。列表保持只读策略。加载和文件读取使用服务持有的读取权限，默认需要审批，Full Access 自动放行。远端 frontmatter 不能安装 hooks 或授予权限。加载指令不会改变后续执行、cron、委派、本地技能或跨来源资源的策略。嵌套 `SKILL.md` 是普通 Markdown。Claude Code 和 Pi 中不增加加载后的审批规则或失效监听。

本范围明确不实现扩展的 acting-window 激活及特殊执行、跨来源审批模型。它通过普通工具提供动态且经过校验的文本和附件读取，不声称完整符合宿主策略。历史工具结果仍是普通对话历史；重新读取不会重写先前模型上下文。并发调用可以返回不同的有效版本，某次调用发现变化也不会撤销其他调用的结果或审批。

### 服务持有的读取权限

MCP Server 设置为每个 Skill URI 提供 `auto`、`prompt` 或 `disabled` 权限等级，未配置时默认为 `prompt`。加载和附件读取均通过现有运行时审批路径遵守此等级。Full Access 跳过提示，但明确禁用仍然有效。普通发现不返回已禁用条目，服务设置中的目录仍可管理它们。只在 MCP Server 上保存用户配置，不增加激活状态，也不改变后续执行权限。

### 交付与验证

用户明确授权删除激活模型，并豁免 Spec 批准门禁。更新已有提案，不新增另一份职责记录。使用共享真实 MCP fixture 验证协议和宿主；本地仅运行明确受影响的测试文件。Electron 和真实提供商验收与单元测试、构建和 CI 结果分开记录。

## 考虑过的替代方案

- 通过会话激活固定清单并缓存已验证内容：给动态文本读取引入状态、失效管理、跨工具执行分类和审批凭据。直接删除，不把同一套机制移到另一个模块。
- 持久化激活或从消息历史重建：增加存储与恢复信任约定；历史工具结果继续作为普通历史。
- 下载到本地技能目录：破坏按需读取并丢失远端来源。
- 用 SDK 方法替换全部宿主检查：复用官方查询与 Schema，但保留失败即拒绝的分页和工具边界现有的字节、frontmatter 校验。SDK 读取自行发起请求，不能验证已有资源响应。
- 增加 `resources/directory/read`：完整静态清单已经包含文件目录，当前没有产品流程需要额外目录 API。

## 验证

- AC1 — `src/main/ai/mcp/connections/ClientMcpConnection.ts` 与 `src/main/ai/mcp/McpRuntimeService.ts` 按能力门控实现分页发现与直接查询，对未声明能力服务不发扩展请求；由 `src/main/ai/mcp/connections/__tests__/McpSkillsWire.test.ts` 与 `src/main/ai/mcp/__tests__/McpRuntimeService.test.ts` 覆盖。
- AC2 — `src/main/ai/mcp/servers/skills.ts` 分离 `list_mcp_skills`、`load_mcp_skill`（仅读 `SKILL.md`）与按需 `read_mcp_skill_file`；由 `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts` 覆盖。
- AC3 — `src/main/ai/mcp/McpCatalogService.ts` 与 `src/main/ai/mcp/servers/skills.ts` 以 `(serverId, skillUri)` 唯一标识远端技能，独立于本地技能与重名条目；由 `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts` 覆盖。
- AC4 — `src/main/ai/mcp/servers/skills.ts` 与 `src/main/ai/mcp/connections/ClientMcpConnection.ts` 校验清单、根目录范围、字节长度、SHA-256 摘要、frontmatter 一致性、512 文件 / 16 MiB 边界并解释拒绝 `resources: "dynamic"`；由 `src/main/ai/mcp/connections/__tests__/McpSkillsWire.test.ts` 与 `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts` 覆盖。
- AC5 — `src/main/ai/mcp/servers/skills.ts` 与 `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts` 将加载纳入普通工具审批路径，不授予后续执行权限。
- AC6 — `src/main/ai/mcp/servers/skills.ts` 通过指定来源 MCP 连接校验当前清单并按需读取附件，无需预先加载；由 `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts` 覆盖。
- AC7 — `src/main/ai/mcp/servers/skills.ts` 每次调用拉取最新远端清单与内容且不保留跨调用激活缓存；由 `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts` 覆盖。
- AC8 — 真实 MCP 协议 fixture 的发现、加载与按需读取由 `src/main/ai/mcp/connections/__tests__/McpSkillsWire.test.ts` 与 `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts` 覆盖（PR #22382）。
- AC9 — `src/main/ai/mcp/McpCatalogService.ts` 与 `src/main/ai/mcp/McpRuntimeService.ts` 保持本地技能可用并将不可用来源与空目录分开报告；由 `src/main/ai/mcp/__tests__/McpRuntimeService.test.ts` 覆盖。
- AC10 — `docs/dev/references/ai/mcp-skills-client.md` 与本双语 Agent Note 记录请求级 MCP Skills 客户端契约与限制。
- AC11 — `src/main/ai/mcp/servers/skills.ts` 与 `src/main/ai/mcp/McpRuntimeService.ts` 的请求级实现不含 Skill 专属会话激活缓存、执行工具分类或通用资源拦截器；由 `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts` 验证。
- AC12 — `migrations/sqlite-drizzle/0042_agent_history_artifacts_and_mcp.sql`、`src/main/ai/mcp/servers/skills.ts` 与 `src/main/ai/mcp/McpCatalogService.ts` 持久化按 URI 配置的 `auto`/`prompt`/`disabled` 权限并从发现列表过滤已禁用项；由 `src/main/ai/mcp/servers/__tests__/mcpSkills.test.ts` 与 `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts` 覆盖。

## 影响

远端指令属于不可信工具结果上下文。普通工具策略是唯一执行审批边界，本范围不实现扩展特殊的 acting-window 保证。调用方可能在不同读取间混用版本；后续读取不会撤回先前指令。动态清单和 Assistant 聊天仍不受支持。
