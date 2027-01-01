# Agent Note: 只保留一个 Cherry Assistant，可以删除，也可以加回来

Status: implemented

[English](2026-12-29-single-cherry-assistant.md) | 中文

## 问题

以前每份用户数据一开始就有两个内置智能体：Cherry Assistant（Cherry 小助手）和 Cherry Support（产品反馈）。两者加载同一套产品支持和反馈技能，也都能准备诊断报告。新用户看到两个相似的入口，得自己猜该问哪一个。界面上两个都不能删。主进程里还有几条路径会在内置智能体缺失时悄悄重建，所以只在界面上放开删除，删掉的也留不住。

产品方向是只保留一个 Cherry Assistant，由它同时负责反馈和排查问题。用户可以删除它，也可以从市场把它加回来。

这里的“一个”是指 Cherry Assistant 和 Cherry Support 合成一个，不限制其他内置智能体。Cherry Doctor 的分工不变，仍然不能删除。

## 现状与证据

以下是这次改动之前的行为。

| 方面 | 改动之前 |
| --- | --- |
| 创建 | `CherryAssistantSeeder`（版本 2）和 `CherrySupportSeeder`（版本 3）各自检查有没有对应角色的行，包括已归档的行，没有就插入一行。 |
| 删除后重启 | 归档的行会阻止重新创建。过期清理或永久删除之后，行已经不在，下一次提高初始化版本号时会再次插入。 |
| 反馈入口 | `ai.agent.support_session.create` 调用 `ensureBuiltinAgentTx`，恢复或新建 Support。 |
| 划词操作和技能试用 | `ai.agent.assistant_session.create` 和 `ai.agent.skill_session.create` 对 Assistant 调用同一个方法。如果唯一的 Assistant 已归档，它会插入第二个，而不是恢复原来那个。 |
| 删除 | 列表、菜单和资源库通过 `isProtectedBuiltinAgentRole` 隐藏或拒绝删除。主进程的归档和删除命令不检查角色。 |
| 市场 | 智能体模板会打开创建向导。没有上架任何内置智能体。列表卡片和详情页头部都用 `EmojiIcon` 画头像，遇到 Cherry 头像的值会直接显示成文字。 |
| 没有任何智能体 | 如果也没有打开的会话，工作页会显示选择页：主区域是空的，下方的输入框不能发送。“暂无智能体”和**新建智能体**要点开智能体选择器才看得到。 |

`isProtectedBuiltinAgentRole` 当时管的不只是“能不能删”，它的其他用途都保留了下来。它决定哪些智能体会被分配默认模型（`OnboardingPage.tsx`、`defaultModelAdoption.ts`），禁止智能体修改自己的配置（`agentConfigTool.ts`、`builtinAgentCapabilities.ts`），并在协作中把智能体标为只读（`agentCollaboration.ts`）。

### 头像历史

| 日期 | 变化 |
| --- | --- |
| 2026-04-17 | [#14333](https://github.com/CherryHQ/cherry-studio/pull/14333) 给 Cherry Assistant 设了 🍒。此前它没有头像，显示的是通用的 ⭐️。 |
| 2026-12-18 | [#28698](https://github.com/CherryHQ/cherry-studio/pull/28698) 随 v2.2.10 发布，把 🍒 换成红色小芽 `cherry-ip:sprout`，与聊天的默认助手保持一致。`DefaultAvatarUpgradeSeeder` 版本 1 把已存的 🍒 一次性换掉。 |
| 2026-12-31 | [#31145](https://github.com/CherryHQ/cherry-studio/pull/31145) 把红色小芽换成 `cherry-ip:cloud`，具体见下文。 |

在头像选择器里选红色小芽，存下来的也是 `cherry-ip:sprout`。所以数据库当时分不清“没改过默认值”和“特意选了红色小芽”。其他选择都能分清，包括上传的图片。

## 限界上下文与领域模型

- **内置角色**是由服务端管理的身份，存在 `configuration.builtin_role` 里。普通的创建智能体流程不能设置它。
- **使用中、已归档、不存在**是一个角色在一份用户数据里的三种状态。已归档的行在回收站里，超过 `data.trash.retention_days`（默认 30 天）后被清理。不存在是指没有这一行，可能是删掉了，也可能从未创建。
- **初始化**是一次性的发放。它在 `app_state` 里的记录比那一行留得更久，可以证明这份数据已经得到过该智能体。
- **加回**是用户主动做的操作，让 Cherry Assistant 重新可用。它和开始会话是两回事。
- **受保护**和**可删除**是角色的两个独立属性。

| 角色 | 受保护 | 可删除 | 在市场上架 | 新用户数据里自动创建 |
| --- | --- | --- | --- | --- |
| Cherry Assistant | 是 | 是 | 是 | 是 |
| Cherry Support | 是 | 是 | 否 | 否 |
| Cherry Doctor | 是 | 否 | 否 | 否，按需创建 |

## 所有权与边界

- `AgentService` 负责按角色查找和创建，并保证一个角色最多只有一个使用中的行。
- `AgentLifecycleService` 负责归档、恢复和删除。加回时的恢复必须经过它，因为恢复还涉及工作区、定时任务、渠道，以及随智能体一起归档的会话。具体行为以[智能体生命周期文档](../../../../docs/dev/references/ai/agent-lifecycle.md)为准。
- 会话命令只选择已有的智能体，不创建，也不恢复。
- 初始化程序负责发放默认内容和维护身份，不修复用户的删除。
- 渲染进程负责显示状态和发起加回命令，不决定恢复哪一行。

### 安全边界

新用户的反馈对话在比 Support 更宽的环境里进行。这是实际的变化，在此明确接受。

| 边界 | Cherry Support | Cherry Assistant |
| --- | --- | --- |
| Shell 命令 | 在运行时支持的平台上进沙箱，原生 Windows 不支持。沙箱没有覆盖的每次调用都要询问，完全访问下除外。 | 没有沙箱，按普通权限规则处理。 |
| 用户自装的技能、工作区插件 | 忽略 | 加载 |
| 知识库 | 只有绑定到该智能体的 | 全部 |
| 应用工具 | 五个产品支持工具 | Assistant 的默认工具集，包括创建和修改智能体。在渠道会话里，与 Support 相同的五个 |
| 渠道对话里的 Shell 命令 | 一律拒绝 | 新渠道默认拒绝，例外见下文。已有渠道在**智能批准**下照旧执行命令策略允许的命令。 |
| 向外提交反馈 | 由上面的 Shell 审批覆盖 | `assistant-feedback` 对识别出的提交命令进行询问，完全访问下除外；无人值守时，任何模式下都拒绝。藏在脚本里的提交识别不出来。 |
| 诊断报告 | 用户先审阅，之后才会发送 | 相同 |
| 破坏性命令 | 由 `builtin-destructive` 拒绝 | 相同 |

这次改动没有给 Assistant 加沙箱。[沙箱 note](2026-11-26-builtin-agent-sandbox.md) 把 Assistant 的沙箱配置留给以后的 Spec。Support 的定义、提示词、沙箱、命令策略和防护规则都留在代码里，供仍有它的用户使用。

### 渠道里的应用工具

Assistant 在渠道会话里开放与 Support 相同的五个应用工具。以前它在渠道里一个也没有。变化只在于开放哪些工具：审批、权限和防护规则都沿用 Support 原有的，一条也没有放宽。沙箱只管 Shell 命令，本来就不涉及这些工具。渠道对话进行时没有人能回应审批，所以结果如下：

| 工具 | 默认设置 | 开启完全访问，或对该工具开启自动批准 |
| --- | --- | --- |
| `product_info` | 可以执行，返回随应用附带的产品信息 | 相同 |
| `navigate` | 可以执行，但只返回应用内链接 | 相同 |
| `diagnose` | 拒绝 | 可以执行 |
| `apply_setting` | 拒绝 | 可以执行，但只能切换主题 |
| `prepare_diagnostic_report` | 拒绝 | 拒绝 |

**逐次确认**和**智能批准**在中间一列的结果相同。只有 Claude Agent 运行时支持计划模式，它会拒绝全部五个工具，开启了自动批准也一样。默认设置下，渠道里的其他人只会多得到产品信息和一个链接。如果用户自己放宽了设置，他们能接触到的就会比以前多：

- `diagnose` 会返回最近的应用日志、应用设置、提供商名称和主机地址、MCP 服务器的启动命令、本机路径和电脑名称。它只报告提供商有没有 API key，不返回 key 本身。渠道允许的任何人都可以索取这些内容，而允许名单为空时，所有能给机器人发消息的人都算在内。
- 自动批准按工具保存，不分智能体。以前为了 Support 或在桌面端使用而开启过的用户，升级后在 Assistant 的渠道里也会生效，不会再次询问。
- Support 在渠道里拒绝所有 Shell 命令，也忽略用户自装的技能。Assistant 会加载这些技能，在权限模式允许的渠道里也会执行命令。两者都有可能把诊断内容传到渠道以外的地方。

限制办法如下：

- Assistant 在渠道里只得到这五个工具。Support 在渠道里还有 `read_file`、`save_attachment` 和 `move_to_trash`，因为只要挂载了任何一个应用工具，就会连带开启宿主文件工具。Assistant 不能因此得到它们，也不能得到创建或修改智能体的工具。
- `diagnose` 和 `apply_setting` 仍然需要审批，渠道对话不会得到无人值守的授权。即使开启完全访问，诊断报告工具仍然被拒绝。
- 用户文档写明了：开启完全访问或自动批准之后，哪些人能读到诊断内容，并建议给这类渠道设置允许名单。文档还说明，以前开启过的自动批准在这里同样生效。

### 新渠道的默认权限

只有把渠道绑定到 Cherry Assistant 时才会设默认权限。其他新渠道不保存模式：`permissionMode` 为 null，对话时使用智能体的模式（`ChannelMessageHandler.ts`）。**继承智能体设置**保存的也是同一个 null，所以用户选过它的渠道，和没有人选过的渠道看起来一样。这种表示方式没有改变。Assistant 的模式是**智能批准**，所以渠道允许的任何人都可以让它执行命令策略允许的命令。

渠道绑定到 Cherry Assistant 时，如果没有已保存的模式，就保存为**逐次确认**。`AgentChannelService` 在绑定的同时写入。有两条路径都要处理：智能体自己的页面创建的渠道一开始就已绑定，而“设置 › 渠道”先创建不带智能体的渠道，之后才绑定。这条规则只认 Assistant 角色，所以其他智能体的新渠道不保存模式。

默认值只在绑定的那一刻写入。已经绑定 Assistant 的渠道保持原样，无论是 null 还是已保存的模式，所以不需要标记、日期比较或迁移。

| 情况 | 算作 | 权限模式 |
| --- | --- | --- |
| 从任一页面为 Assistant 新建的渠道 | 新建 | 逐次确认 |
| 已经绑定 Assistant 的渠道，升级之后，或者编辑时没有换智能体 | 已有 | 不变 |
| 从其他智能体改绑到 Assistant，或原来没有绑定智能体 | 新建 | 保留已保存的模式。null 会变成逐次确认，即使用户选过继承智能体设置也一样。Assistant 的运行时不支持的模式也按 null 处理，例如 Pi Durable 上的计划模式，改绑时会把它重置为 null。 |
| 从 Assistant 改绑到其他智能体 | 不受这条规则影响 | 新智能体的运行时支持已保存的模式时，予以保留。不支持时会清空，渠道改为继承新智能体的设置。用过这个默认值的渠道也一样：只要支持逐次确认，就会停在这个模式，直到用户修改。 |
| 复制的渠道 | 新建 | 没有复制功能。以后如果增加，必须走同一条创建路径。 |
| 从备份恢复的渠道 | 已有 | 以备份里保存的为准。恢复会替换整个数据库。 |
| Assistant 归档后被恢复或加回 | 已有 | 不变 |
| Assistant 永久删除后重新创建 | 用户重新绑定渠道时算新建 | 与改绑相同。永久删除会让渠道失去智能体。 |

改绑时不保留继承智能体设置，是有意这样设计的。用户当时选择跟随的是上一个智能体，不是 Assistant。如果保留这个选择，渠道就会在没有人决定的情况下，开始跟随 Assistant 的**智能批准**。改绑之后，用户可以重新选择它。

渠道对话进行时没有人能批准，所以逐次确认会拒绝一切需要审批的操作。Assistant 默认使用 Pi Durable 运行时，在那里包括所有 Shell 命令、写文件，以及读取工作区和智能体自有文件以外的大部分内容。已启用的技能、所有智能体共用的输出目录，以及当前这轮对话附带的文件，仍然可以读取。它不影响五个应用工具，因为它们的审批是按工具设置的。`product_info` 和 `navigate` 仍然可以执行，知识库和联网搜索也是。需要执行命令或写文件的技能，在这样的渠道里要等用户放宽权限后才能使用。

Claude Agent 运行时没有这么严格。在 [#25621](https://github.com/CherryHQ/cherry-studio/pull/25621) 更换默认运行时之前创建的 Assistant，可能还在使用它。在那里，Claude Code 会直接执行一些只读命令，例如 `ls`、`git status` 和 `whoami`，不会询问；无人值守时，工作区内的文件编辑也会执行。对那里的所有智能体，逐次确认都是这样工作的。收紧它也会改变已有渠道，所以没有改动。

用户可以在渠道的权限设置里改选其他模式，或选择**继承智能体设置**。只要渠道还绑定着 Assistant，这个选择就一直有效；继承智能体设置保存为 null，默认值不会再盖回来。渠道绑定 Assistant 期间，设置下方有一句说明：

> 选择“智能批准”或“完全访问”，或者继承到其中之一后，能给这个机器人发消息的人都可以让 Cherry Assistant 在这台电脑上执行命令。

渠道设置了允许名单时，这句话改为写明名单允许的人。每个平台都有允许的会话名单，企业微信和钉钉还有允许的用户名单。设置了哪个名单，发消息的人就要通过哪个：

| 设置了哪些名单 | 这句话写明的人 |
| --- | --- |
| 都没有 | 能给这个机器人发消息的人 |
| 只有会话 | 允许的会话里的人 |
| 只有用户 | 允许的用户 |
| 两个都有 | 允许的会话里的允许用户 |

会话名单里列的是会话而不是人。没有设置用户名单时，允许的群里每个成员都算在内。

## 不变量

- 一个角色最多只有一个使用中的智能体，并发请求时也是如此。
- 只有加回操作，或者用户从回收站明确恢复，才能让删掉的内置智能体重新可用。启动、升级、过期清理和会话入口都不会。
- 升级不会合并、归档或删除已有的智能体。
- 升级不会改变已有渠道的权限模式。只有把渠道绑定到 Cherry Assistant 时才使用默认值。
- 会话入口找不到合适的智能体时，不产生任何副作用。
- 新增的内置角色在明确列为可删除之前，都不能删除。
- 头像只要不是原来那个默认值，就不会被改动。

## 生命周期、故障与恢复

| 用户数据 | 结果 |
| --- | --- |
| 新建 | 只有 Cherry Assistant |
| 已有，两个智能体都在 | 两个都保留，会话和设置不变，都可以删除。 |
| 已有，Support 已归档 | Support 仍是归档状态，清理之前可以恢复 |
| 已有，没有 Support | 只有 Cherry Assistant |
| Assistant 已删除，之后重启或升级 | 保持删除状态 |

各入口的行为如下：

| 使用中的智能体 | 反馈 | 默认划词操作、技能试用 |
| --- | --- | --- |
| Support 和 Assistant | Support | Assistant |
| 只有 Assistant | Assistant | Assistant |
| 只有 Support | Support | 提示加回 Cherry Assistant |
| 都没有 | 提示加回 Cherry Assistant | 提示加回 Cherry Assistant |

在提示里确认后，先加回 Assistant，再用原来的工作区或技能继续刚才的操作。关闭提示则什么都不改变。如果加回成功而随后创建会话失败，Assistant 会保留，用户可以重试。已经绑定到某个智能体的划词操作保持原来的行为。

加回按以下顺序处理：

1. 有使用中的 Assistant：直接返回它。
2. 有已归档的 Assistant：恢复最近归档的那个，连同随它归档的会话和设置。它的 ID 不变，所以绑定到它的划词操作会重新生效。和其他恢复一样，置顶不会重建。
3. 都没有：按当前默认值新建一个。如果调用方自己不会开始会话，就附带一个空会话，让它出现在侧边栏里。如果智能体能使用默认聊天模型，就用它，否则不设模型。

如果恢复失败，归档保持原样，也不会另建一个来代替。旧版本可能留下“一个已归档、一个使用中”的情况。这时从回收站恢复归档的那个会被拒绝，并说明原因。用户可以先归档使用中的那个。

删除 Support 之后，只能从回收站恢复。删除确认里写明了这一点。

永久删除 Support，或者从回收站清理它时，也会删除它的数据目录和里面的记忆文件。删除提交之后，`AgentLifecycleService` 用 `removeAgentDataDirectory` 删掉这个目录。只有这一步失败时，目录才会留在磁盘上。这种情况下，之后的清理也不会处理它：它使用固定名称 `cherry-support`，而孤立目录清理只处理以 UUID 命名的目录。提案原本预计这个目录会保留。[#31228](https://github.com/CherryHQ/cherry-studio/pull/31228) 对所有智能体改变了这一点，新的行为已被接受。

放开删除之后，用户可能一个智能体都没有。这时如果没有打开的会话，工作页会显示“还没有智能体”，并提供**从市场添加**和**新建智能体**，代替选择页，因为那里已经没有可选的智能体。智能体被删除后保留下来的会话仍然可以阅读，智能体选择器保持不变。

## 可证伪假设与重审条件

- Assistant 用现有的技能和工具就能处理反馈。如果在 Support 能走到报告审阅的场景里，由 Assistant 开始的反馈对话却走不到，就要重新检查它的指令。
- 行被删除后，初始化记录仍然存在。如果有流程清空 `app_state` 却保留用户的智能体，删除就需要自己的持久标记。
- Cherry Assistant 上的 `cherry-ip:sprout` 几乎都是没改过的默认值。这个默认值在 2026-12-18 才合并，特意选它的人应该很少。这一点没有实际统计。

## 考虑过的替代方案

**保留两个智能体。** [#18498](https://github.com/CherryHQ/cherry-studio/pull/18498) 当时否决了扩展 Cherry Assistant 的做法，为的是让通用协助与产品支持、反馈流程互相独立。现在两者加载同一套产品支持和反馈技能，Assistant 也有同样的诊断工具和报告审阅。继续分开，主要的结果是让用户多做一次选择。它仍然提供的是上文列出的、Support 更窄的运行环境，已有用户会继续保有。

**升级时合并或移除 Support。** 会话、绑定的渠道和定时任务都属于某个具体的智能体。用户没有要求就移动或删除它们，等于为了列表整洁拿用户数据冒险。

**区分新老用户。** 恢复过备份或导入过数据的情况下，没有可靠的判断依据。看 Support 那一行在不在，就已经能得到正确结果。

**放宽 `isProtectedBuiltinAgentRole`。** 这样会同时改变默认模型分配、自我配置和协作的行为。

**继续按需重建。** 打开一次反馈就会撤销的删除，不算删除。

**让 Assistant 使用 Support 的封闭环境。** 用户会在通用智能体里失去自己安装的技能。

**修改 Assistant 自己的模式，或者修改渠道没有模式时的取值。** 两种做法都会连带收紧已有渠道，前一种还会改变桌面端的对话。

**换回 🍒，或者保留小芽。** Emoji 无法在头像里显示活动状态。小芽同时也是聊天默认助手的头像，两者仍然难以区分。

## 决定

1. **初始化。** `CherrySupportSeeder` 只维护已有的行：角色清理、身份认领和改名。版本仍为 3。`CherryAssistantSeeder` 的记录如果已经是版本 2 或更高，就不再插入。版本 1 只在 2.0 预发布版里出现过，当时可能决定不创建 Assistant，所以不算已经发放。
2. **会话命令。** `ai.agent.feedback_session.create` 取代了 Support 的命令。它在同一个写事务里选择智能体并创建会话。Assistant 和技能命令要求有使用中的 Assistant。缺少所需的智能体时，三者都返回 `AI_AGENT_ASSISTANT_MISSING`。Doctor 保留自己的按需创建路径。
3. **加回。** `ai.agent.assistant.add_back` 返回智能体 ID，以及结果是 `existing`、`restored` 还是 `created`。它在该角色的锁内执行，并在写事务里再检查一次。恢复任何内置智能体时，都同样检查是否已有使用中的行。
4. **删除。** 由主进程的 `AgentService.assertDeletable` 判断。它允许普通智能体、Cherry Assistant 和 Cherry Support，拒绝其他所有角色，包括当前版本不认识的。`AgentLifecycleService` 在级联处理会话之前调用它，所以被拒绝时不会中断任何工作。已经归档的智能体可以通过，这样才能到期清理。界面没有自己的角色检查：智能体列表不包含 Doctor，列出的每个智能体都提供现有的归档和永久删除流程。
5. **市场。** 在智能体里置顶一个内置的 Cherry Assistant 条目，显示为**添加**或**已添加**。点一下就执行加回命令，不经过创建向导。列表里的卡片和详情页头部都用 `AvatarGlyph` 画头像，Cherry 预设头像和其他模板的 emoji 头像它都能画。
6. **头像。** 默认头像是现有预设 `cherry-ip:cloud`（“云朵精灵”），使用默认的樱桃红。Support 和聊天默认助手的头像没有变。
7. **没有智能体时的页面。** 没有可选的智能体、也没有打开的会话时，`AgentPage.tsx` 显示上文所述的空状态。**从市场添加**打开市场的智能体列表，Cherry Assistant 在那里置顶。**新建智能体**打开创建对话框。有智能体可选时，选择页保持不变。
8. **渠道里的应用工具。** `builtinAgentCapabilities.ts` 把这五个工具列为 Assistant 的渠道工具，宿主文件工具在渠道里仍不挂载。审批预设和防护规则都没有变。
9. **新渠道的默认值。** `AgentChannelService` 为 Assistant 创建渠道，或者把渠道的智能体改为 Assistant 时，如果渠道的 `permissionMode` 为 null，就保存为逐次确认。绑定的智能体是 Assistant 时，`ChannelPermissionMode.tsx` 显示关于执行命令的那句说明，按允许名单分四种写法。`agent.json` 里自带的模式和 `ChannelMessageHandler.ts` 里没有模式时的取值都没有变。
10. **文案和文档。** 反馈出错提示和诊断就绪提示在所有语言里都不写具体是哪个智能体。只在 Support 上显示的文字保留。中英文用户指南都只介绍一个 Cherry Assistant。[划词智能体窗口 note](2026-10-27-selection-agent-window.md) 注明了它的会话路由不再重建被删除的 Assistant。

改动分五层交付，通过 [#31106](https://github.com/CherryHQ/cherry-studio/pull/31106)（主进程和渠道）、[#31145](https://github.com/CherryHQ/cherry-studio/pull/31145)（市场、头像和界面上的删除）和 [#31162](https://github.com/CherryHQ/cherry-studio/pull/31162)（新用户数据）合并。先有加回的办法，再放开删除。Assistant 能接手反馈，并且它的新渠道已经使用更严格的默认值之后，才停止创建 Support。

## 兼容性与迁移

不改动任何表或列。已有的智能体、会话、渠道和定时任务都不受影响，每个渠道的权限模式也不变。逐次确认是现有的取值，所以降级之后，新渠道仍会保持它。

头像迁移 `CherryAssistantAvatarUpgradeSeeder` 是一个一次性初始化程序，在 `DefaultAvatarUpgradeSeeder` 之后运行。只有同时满足以下条件，才会把头像改成 `cherry-ip:cloud`：角色是 Cherry Assistant，存储的头像恰好是 `cherry-ip:sprout`，并且没有上传图片。已归档的行也包括在内，这样恢复出来的 Assistant 也是新头像。

- 从 v2.2.10 之前升级、仍是 🍒 的用户数据会直接换成新头像，因为之前的升级程序读取的是当前默认值。
- 在那次升级已经执行过之后选的 🍒 是用户特意选的，予以保留。
- 本次迁移之后再选回小芽的，予以保留。
- 迁移之前就特意选了红色小芽的，会被换掉一次。这无法避免，用户可以再选回来。

降级不会损坏数据。旧版本可能在打开反馈时重建 Support，之后再升级时，它会作为已有的智能体保留下来。

## 影响

- 新用户数据里只有一个可以求助的内置智能体。已有用户的 Support 会保留到用户自己删除为止；离开回收站之后，就不能再恢复。
- 永久删除 Support 也会删除它积累的记忆文件，在应用里无法找回。
- 新用户的反馈对话没有 Shell 沙箱，还会加载用户自装的技能。报告审阅仍然有效，对已识别提交命令的审批在完全访问以外也仍然有效，但两者都发现不了藏在脚本里的提交。给 Assistant 加沙箱可以补上这个缺口，需要单独的 Spec。
- 已有的 Assistant 渠道，以及用户自己放宽了权限的新渠道，渠道允许的任何人都可以让 Assistant 执行命令策略允许的命令，而且没有沙箱。Support 会拒绝这些命令。改动之前就是这样，并不是这五个工具带来的。权限设置下方的说明会让用户看到这一点。
- 渠道改绑到 Assistant 时，会保留为上一个智能体选过的较宽模式。同样的模式在 Support 上从不允许执行 Shell 命令，在 Assistant 上则允许。一选中 Assistant，就会出现同一句说明。
- 在 Claude Agent 运行时上，逐次确认并不等于只读。那里的 Assistant 在新渠道里仍然可以编辑工作区文件，并执行一些只读命令。
- 用户删掉 Assistant 之后，可以通过三个入口、市场和没有智能体时的页面把它加回来。
- 聊天默认助手的英文名也是“Cherry Assistant”。市场条目放在智能体里，以便区分两者。
- 新增内置角色时，没有机制强制决定它能不能删除。`assertDeletable` 在明确列出之前一律拒绝，这是安全的默认值。

## 验证

各层在合并时记录了证据：[第 1 层](https://github.com/CherryHQ/cherry-studio/pull/31106/artifacts/1)、[第 2 层](https://github.com/CherryHQ/cherry-studio/pull/31142/artifacts/1)、[第 3 层](https://github.com/CherryHQ/cherry-studio/pull/31145/artifacts/1)、[第 4 层](https://github.com/CherryHQ/cherry-studio/pull/31161/artifacts/1)和[第 5 层](https://github.com/CherryHQ/cherry-studio/pull/31162/artifacts/1)。下文的“Electron”是指在 macOS 上用临时用户数据实际运行。没有覆盖的有：真实的聊天平台账号、渠道里真实的模型回复、恢复备份文件，以及在 Windows 或 Linux 上手动运行。

- AC1 — `cherrySupportSeeder.test.ts`、在 macOS 和 Windows 上运行的冒烟测试 `singleCherryAssistant.test.ts`，以及用新用户数据运行的 Electron。
- AC2 — `cherrySupportSeeder.test.ts`，包括模拟升到版本 4，以及用改动之前的版本留下的用户数据运行的 Electron。
- AC3 — `cherrySupportSeeder.test.ts`：清理不可信的角色、对使用中和已归档的行认领身份，以及保留自定义名称的改名。没有在 Electron 里验证。
- AC4 — `cherryAssistantSeeder.test.ts` 和 `cherrySupportSeeder.test.ts`，使用真实数据库，覆盖归档、过期清理和永久删除之后。Assistant 还在 Electron 里验证过。
- AC5 — `createFeedbackSession.test.ts`。
- AC6 — Electron：三个入口都试过关闭和确认，技能和工作区都保留。提示由 `runWithCherryAssistant.test.ts` 和 `SelectionAgentWindow.test.tsx` 覆盖。
- AC7 — `AgentLifecycleService.addBackAssistant.test.ts`，使用真实的数据库、调度器和 JobManager，以及 Electron。
- AC8 — `AgentLifecycleService.addBackAssistant.test.ts`，以及 Electron：三个并发请求只得到一个 Assistant。
- AC9 — `AgentService.test.ts`、`AgentLifecycleService.workspace.test.ts`、`ArchiveDomainSections.test.tsx` 和 Electron。
- AC10 — `MarketplaceTemplates.test.tsx`、`MarketplacePage.test.tsx`、`marketplaceTemplateCatalog.test.ts` 和 Electron。
- AC11 — `ConversationOwnerDeletion.integration.test.ts`：Assistant 和 Support 可以归档和删除，Doctor 和未知角色在级联处理会话之前就被拒绝。`AgentService.test.ts` 确认列表不包含 Doctor。`DeleteConversationOwnerConfirmDialog.test.tsx` 和 `ResourceDeleteConfirmDialog.test.tsx` 覆盖 Support 的确认框。
- AC12 — `defaultModelAdoption.test.ts`、`agentConfigTools.integration.test.ts`、`builtinAgentCapabilities.test.ts` 和 `OnboardingPage.test.tsx`。没有在 Electron 里验证。
- AC13 — `CherryAssistantAvatarUpgradeSeeder.test.ts`、`DefaultAvatarUpgradeSeeder.test.ts` 和 Electron。
- AC14 — `builtinAgentCapabilities.test.ts`、`buildMcpServers.test.ts`、`settingsBuilder.test.ts` 和 `PiDurableRuntimeConnection.native.test.ts`，最后一个使用真实的内置服务器。
- AC15 — Support 的能力、配置准备、Pi Durable 和工具审批测试未经修改，全部通过。
- AC16 — `sharedBuiltinAgentCopy.test.ts`，覆盖全部 18 种语言。
- AC17 — `pnpm docs:check` 和 `pnpm website-docs:check`。
- AC18 — `AgentPage.test.tsx`、`AgentChatArtifactPane.test.tsx`、`useSession.replayedError.test.tsx`，以及在 Electron 里使用**从市场添加**。**新建智能体**只有渲染进程测试覆盖。
- AC19 — `AgentChannelService.test.ts`，使用真实数据库，以及在 Electron 里从两个页面创建。
- AC20 — `AgentChannelService.test.ts` 和 `AgentLifecycleService.addBackAssistant.test.ts`。在 Electron 里，升级后的用户数据中，渠道在数据库里逐字节相同。
- AC21 — `AgentChannelService.test.ts`。
- AC22 — Claude Agent 运行时由 `settingsBuilder.test.ts` 覆盖，Pi Durable 由 `PiDurableRuntimeConnection.native.test.ts` 覆盖。
- AC23 — `AgentChannels.test.tsx`、`ChannelsSettings.test.tsx`、`AgentProfilePane.test.tsx` 和 `EditDialogs.test.tsx`。`WeComAdapter.test.ts` 和 `DingTalkAdapter.test.ts` 检查每种名单组合允许哪些人。在 Electron 里，四种情况显示的说明都正确。
- AC24 — `builtinAgentCapabilities.test.ts`、`settingsBuilder.test.ts` 和 `PiDurableRuntimeConnection.native.test.ts`，使用已保存的自动批准选择。
