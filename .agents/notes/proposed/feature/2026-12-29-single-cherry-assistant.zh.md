# Agent Note: 只保留一个 Cherry Assistant，可以删除，也可以加回来

Status: proposed

[English](2026-12-29-single-cherry-assistant.md) | 中文

## 问题

现在每份用户数据一开始就有两个内置智能体：Cherry Assistant（Cherry 小助手）和 Cherry Support（产品反馈）。两者加载同一套产品支持和反馈技能，也都能准备诊断报告。新用户看到两个相似的入口，得自己猜该问哪一个。界面上两个都不能删。主进程里还有几条路径会在内置智能体缺失时悄悄重建，所以只在界面上放开删除，删掉的也留不住。

产品方向是只保留一个 Cherry Assistant，由它同时负责反馈和排查问题。用户可以删除它，也可以从市场把它加回来。

这里的“一个”是指 Cherry Assistant 和 Cherry Support 合成一个，不限制其他内置智能体。Cherry Doctor 的分工不变，仍然不能删除。

## 现状与证据

| 方面 | 现在的行为 |
| --- | --- |
| 创建 | `CherryAssistantSeeder`（版本 2）和 `CherrySupportSeeder`（版本 3）各自检查有没有对应角色的行，包括已归档的行，没有就插入一行。 |
| 删除后重启 | 归档的行会阻止重新创建。过期清理或永久删除之后，行已经不在，下一次提高初始化版本号时会再次插入。 |
| 反馈入口 | `ai.agent.support_session.create` 调用 `ensureBuiltinAgentTx`，恢复或新建 Support。 |
| 划词操作和技能试用 | `ai.agent.assistant_session.create` 和 `ai.agent.skill_session.create` 对 Assistant 调用同一个方法。如果唯一的 Assistant 已归档，它会插入第二个，而不是恢复原来那个。 |
| 删除 | 列表、菜单和资源库通过 `isProtectedBuiltinAgentRole` 隐藏或拒绝删除。主进程的归档和删除命令不检查角色。 |
| 市场 | 智能体模板会打开创建向导。没有上架任何内置智能体。列表卡片和详情页头部都用 `EmojiIcon` 画头像，遇到 Cherry 头像的值会直接显示成文字。 |
| 没有任何智能体 | 如果也没有打开的会话，工作页会显示现有的选择页：主区域是空的，下方的输入框不能发送。“暂无智能体”和**新建智能体**要点开智能体选择器才看得到。 |

`isProtectedBuiltinAgentRole` 管的不只是“能不能删”。它还决定哪些智能体会被分配默认模型（`OnboardingPage.tsx`、`defaultModelAdoption.ts`），禁止智能体修改自己的配置（`agentConfigTool.ts`、`builtinAgentCapabilities.ts`），并在协作中把智能体标为只读（`agentCollaboration.ts`）。

### 头像历史

| 日期 | 变化 |
| --- | --- |
| 2026-04-17 | [#14333](https://github.com/CherryHQ/cherry-studio/pull/14333) 给 Cherry Assistant 设了 🍒。此前它没有头像，显示的是通用的 ⭐️。 |
| 2026-12-18 | [#28698](https://github.com/CherryHQ/cherry-studio/pull/28698) 随 v2.2.10 发布，把 🍒 换成红色小芽 `cherry-ip:sprout`，与聊天的默认助手保持一致。`DefaultAvatarUpgradeSeeder` 版本 1 把已存的 🍒 一次性换掉。 |

在头像选择器里选红色小芽，存下来的也是 `cherry-ip:sprout`。所以数据库分不清“没改过默认值”和“特意选了红色小芽”。其他选择都能分清，包括上传的图片。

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
| Cherry Doctor | 是 | 否 | 否 | 否，和现在一样按需创建 |

## 所有权与边界

- `AgentService` 负责按角色查找和创建，并保证一个角色最多只有一个使用中的行。
- `AgentLifecycleService` 负责归档、恢复和删除。加回时的恢复必须经过它，因为恢复还涉及工作区、定时任务、渠道，以及随智能体一起归档的会话。具体行为以[智能体生命周期文档](../../../../docs/dev/references/ai/agent-lifecycle.md)为准。
- 会话命令只选择已有的智能体，不创建，也不恢复。
- 初始化程序负责发放默认内容和维护身份，不修复用户的删除。
- 渲染进程负责显示状态和发起加回命令，不决定恢复哪一行。

### 安全边界

新用户的反馈对话会在比 Support 更宽的环境里进行。这是实际的变化，本 Spec 明确接受它。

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

本 Spec 不给 Assistant 加沙箱。[沙箱 note](../../implemented/feature/2026-11-26-builtin-agent-sandbox.md) 已经把 Assistant 的沙箱配置留给以后的 Spec。Support 的定义、提示词、沙箱、命令策略和防护规则都留在代码里，供仍有它的用户使用。

### 渠道里的应用工具

Assistant 在渠道会话里开放与 Support 相同的五个应用工具。现在它在渠道里一个也没有。变化只在于开放哪些工具：审批、权限和防护规则都沿用 Support 现有的，一条也不放宽。沙箱只管 Shell 命令，本来就不涉及这些工具。渠道对话进行时没有人能回应审批，所以结果如下：

| 工具 | 默认设置 | 开启完全访问，或对该工具开启自动批准 |
| --- | --- | --- |
| `product_info` | 可以执行，返回随应用附带的产品信息 | 相同 |
| `navigate` | 可以执行，但只返回应用内链接 | 相同 |
| `diagnose` | 拒绝 | 可以执行 |
| `apply_setting` | 拒绝 | 可以执行，但只能切换主题 |
| `prepare_diagnostic_report` | 拒绝 | 拒绝 |

**逐次确认**和**智能批准**在中间一列的结果相同。只有 Claude Agent 运行时支持计划模式，它会拒绝全部五个工具，开启了自动批准也一样。默认设置下，渠道里的其他人只会多得到产品信息和一个链接。如果用户自己放宽了设置，他们能接触到的就会比现在多：

- `diagnose` 会返回最近的应用日志、应用设置、提供商名称和主机地址、MCP 服务器的启动命令、本机路径和电脑名称。它只报告提供商有没有 API key，不返回 key 本身。渠道允许的任何人都可以索取这些内容，而允许名单为空时，所有能给机器人发消息的人都算在内。
- 自动批准按工具保存，不分智能体。以前为了 Support 或在桌面端使用而开启过的用户，升级后在 Assistant 的渠道里也会生效，不会再次询问。
- Support 在渠道里拒绝所有 Shell 命令，也忽略用户自装的技能。Assistant 会加载这些技能，在权限模式允许的渠道里也会执行命令。两者都有可能把诊断内容传到渠道以外的地方。

限制办法如下：

- Assistant 在渠道里只得到这五个工具。Support 在渠道里还有 `read_file`、`save_attachment` 和 `move_to_trash`，因为只要挂载了任何一个应用工具，就会连带开启宿主文件工具。Assistant 不能因此得到它们，也不能得到创建或修改智能体的工具。
- `diagnose` 和 `apply_setting` 仍然需要审批，渠道对话不会得到无人值守的授权。即使开启完全访问，诊断报告工具仍然被拒绝。
- 用户文档要写明：开启完全访问或自动批准之后，哪些人能读到诊断内容，并建议给这类渠道设置允许名单。文档还要说明，以前开启过的自动批准在这里同样生效。

### 新渠道的默认权限

现在没有任何地方给渠道设默认权限。新渠道不保存模式：`permissionMode` 为 null，对话时使用智能体的模式（`ChannelMessageHandler.ts`）。**继承智能体设置**保存的也是同一个 null，所以用户选过它的渠道，和没有人选过的渠道看起来一样。本 Spec 保留这种表示方式。Assistant 的模式是**智能批准**，所以渠道允许的任何人都可以让它执行命令策略允许的命令。

以后，渠道绑定到 Cherry Assistant 时，如果没有已保存的模式，就保存为**逐次确认**。`AgentChannelService` 在绑定的同时写入。有两条路径都要处理：智能体自己的页面创建的渠道一开始就已绑定，而“设置 › 渠道”先创建不带智能体的渠道，之后才绑定。这条规则只认 Assistant 角色，所以其他智能体的新渠道仍然不保存模式。

默认值只在绑定的那一刻写入。已经绑定 Assistant 的渠道保持原样，无论是 null 还是已保存的模式，所以不需要标记、日期比较或迁移。

| 情况 | 算作 | 权限模式 |
| --- | --- | --- |
| 从任一页面为 Assistant 新建的渠道 | 新建 | 逐次确认 |
| 已经绑定 Assistant 的渠道，升级之后，或者编辑时没有换智能体 | 已有 | 不变 |
| 从其他智能体改绑到 Assistant，或原来没有绑定智能体 | 新建 | 保留已保存的模式。null 会变成逐次确认，即使用户选过继承智能体设置也一样。Assistant 的运行时不支持的模式也按 null 处理，例如 Pi Durable 上的计划模式，现在改绑时会把它重置为 null。 |
| 从 Assistant 改绑到其他智能体 | 不受这条规则影响 | 与现在一样，保留已保存的模式。用过这个默认值的渠道会停在逐次确认，直到用户修改。 |
| 复制的渠道 | 新建 | 现在没有复制功能。以后如果增加，必须走同一条创建路径。 |
| 从备份恢复的渠道 | 已有 | 以备份里保存的为准。恢复会替换整个数据库。 |
| Assistant 归档后被恢复或加回 | 已有 | 不变 |
| Assistant 永久删除后重新创建 | 用户重新绑定渠道时算新建 | 与改绑相同。永久删除会让渠道失去智能体。 |

改绑时不保留继承智能体设置，是有意这样设计的。用户当时选择跟随的是上一个智能体，不是 Assistant。如果保留这个选择，渠道就会在没有人决定的情况下，开始跟随 Assistant 的**智能批准**。改绑之后，用户可以重新选择它。

渠道对话进行时没有人能批准，所以逐次确认会拒绝一切需要审批的操作。Assistant 默认使用 Pi Durable 运行时，在那里包括所有 Shell 命令、写文件，以及读取工作区和智能体自有文件以外的大部分内容。已启用的技能、所有智能体共用的输出目录，以及当前这轮对话附带的文件，仍然可以读取。它不影响五个应用工具，因为它们的审批是按工具设置的。`product_info` 和 `navigate` 仍然可以执行，知识库和联网搜索也是。需要执行命令或写文件的技能，在这样的渠道里要等用户放宽权限后才能使用。

Claude Agent 运行时没有这么严格。在 [#25621](https://github.com/CherryHQ/cherry-studio/pull/25621) 更换默认运行时之前创建的 Assistant，可能还在使用它。在那里，Claude Code 会直接执行一些只读命令，例如 `ls`、`git status` 和 `whoami`，不会询问；无人值守时，工作区内的文件编辑也会执行。对那里的所有智能体，逐次确认现在就是这样工作的。收紧它也会改变已有渠道，所以本 Spec 不做。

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

在提示里确认后，先加回 Assistant，再用原来的工作区或技能继续刚才的操作。关闭提示则什么都不改变。如果加回成功而随后创建会话失败，Assistant 会保留，用户可以重试。已经绑定到某个智能体的划词操作保持现在的行为。

加回按以下顺序处理：

1. 有使用中的 Assistant：直接返回它。
2. 有已归档的 Assistant：恢复最近归档的那个，连同随它归档的会话和设置。它的 ID 不变，所以绑定到它的划词操作会重新生效。和其他恢复一样，置顶不会重建。
3. 都没有：按当前默认值新建一个。如果调用方自己不会开始会话，就附带一个空会话，让它出现在侧边栏里。如果智能体能使用默认聊天模型，就用它，否则不设模型，与现在相同。

如果恢复失败，归档保持原样，也不会另建一个来代替。旧版本可能留下“一个已归档、一个使用中”的情况。这时从回收站恢复归档的那个会被拒绝，并说明原因。用户可以先归档使用中的那个。

删除 Support 之后，只能从回收站恢复。删除确认里要写明这一点。

永久删除 Support 时，它的数据目录会保留，和现在一样。这个目录使用固定名称 `cherry-support`，而孤立目录清理只处理以 UUID 命名的目录，所以它的记忆文件仍会留在用户的电脑上。本 Spec 不改变这一点。

放开删除之后，用户可能一个智能体都没有。这时如果没有打开的会话，工作页会显示“还没有智能体”，并提供**从市场添加**和**新建智能体**，代替选择页，因为那里已经没有可选的智能体。智能体被删除后保留下来的会话仍然可以阅读，智能体选择器和现在一样。

## 可证伪假设与重审条件

- Assistant 用现有的技能和工具就能处理反馈。如果在 Support 能走到报告审阅的场景里，由 Assistant 开始的反馈对话却走不到，发布前要重新检查它的指令。
- 行被删除后，初始化记录仍然存在。如果有流程清空 `app_state` 却保留用户的智能体，删除就需要自己的持久标记。
- Cherry Assistant 上的 `cherry-ip:sprout` 几乎都是没改过的默认值。这个默认值在 2026-12-18 才合并，特意选它的人应该很少。这一点没有实际统计。

## 考虑过的替代方案

**保留两个智能体。** [#18498](https://github.com/CherryHQ/cherry-studio/pull/18498) 当时否决了扩展 Cherry Assistant 的做法，为的是让通用协助与产品支持、反馈流程互相独立。现在两者加载同一套产品支持和反馈技能，Assistant 也有同样的诊断工具和报告审阅。继续分开，主要的结果是让用户多做一次选择。它仍然提供的是上文列出的、Support 更窄的运行环境，已有用户会继续保有。

**升级时合并或移除 Support。** 会话、绑定的渠道和定时任务都属于某个具体的智能体。用户没有要求就移动或删除它们，等于为了列表整洁拿用户数据冒险。

**区分新老用户。** 恢复过备份或导入过数据的情况下，没有可靠的判断依据。看 Support 那一行在不在，就已经能得到正确结果。

**放宽 `isProtectedBuiltinAgentRole`。** 这会同时改变默认模型分配、自我配置和协作的行为。

**继续按需重建。** 打开一次反馈就会撤销的删除，不算删除。

**让 Assistant 使用 Support 的封闭环境。** 用户会在通用智能体里失去自己安装的技能。

**修改 Assistant 自己的模式，或者修改渠道没有模式时的取值。** 两种做法都会连带收紧已有渠道，前一种还会改变桌面端的对话。

**换回 🍒，或者保留小芽。** Emoji 无法在头像里显示活动状态。小芽同时也是聊天默认助手的头像，两者仍然难以区分。

## 提案

以下名称是暂定的，行为不是。

1. **初始化。** 只移除 `CherrySupportSeeder` 的创建分支。保留角色清理、身份认领和改名，版本仍为 3。`CherryAssistantSeeder` 的记录如果已经是版本 2 或更高，就不得再插入。版本 1 只在 2.0 预发布版里出现过，当时可能决定不创建 Assistant，所以不算已经发放。
2. **会话命令。** 反馈命令在同一个写事务里选择智能体并创建会话。Assistant 和技能命令要求有使用中的 Assistant。三者都返回带类型的“Assistant 不存在”错误。Doctor 保留自己的按需创建路径。
3. **加回。** 新命令返回智能体 ID，以及结果是 `existing`、`restored` 还是 `created`。它在该角色的锁内执行，并在写事务里再检查一次。恢复任何内置智能体时，都同样检查是否已有使用中的行。
4. **删除。** 新增一个独立的判断，逐个角色明确列出，默认不可删除。只有负责删除的检查改用它：`useAgentRemoval.ts`、`AgentResourceList.tsx`、`Sessions.tsx`、`MinimalAgentList.tsx`、`ResourceCardMenu.tsx` 和 `useResourceCatalogController.ts`。删除沿用现有的归档、永久删除流程和确认框。
5. **市场。** 在智能体里置顶一个内置的 Cherry Assistant 条目，显示为**添加**或**已添加**。点一下就执行加回命令，不经过创建向导。默认头像是 Cherry 预设头像，所以列表里的卡片和详情页头部都必须能画出它。两处都改用现有的 `AvatarGlyph`，其他模板的 emoji 头像它也照常能画。
6. **头像。** 默认头像改为现有预设 `cherry-ip:cloud`（“云朵精灵”），使用默认的樱桃红。不需要新素材。Support 和聊天默认助手的头像不变。
7. **没有智能体时的页面。** 没有可选的智能体、也没有打开的会话时，`AgentPage.tsx` 显示上文所述的空状态。**从市场添加**打开市场的智能体列表，Cherry Assistant 在那里置顶。**新建智能体**打开现有的创建对话框。有智能体可选时，选择页保持不变。
8. **渠道里的应用工具。** 在 `builtinAgentCapabilities.ts` 里把这五个工具列为 Assistant 的渠道工具，并让宿主文件工具在渠道里保持不挂载。审批预设和防护规则都不变。
9. **新渠道的默认值。** `AgentChannelService` 为 Assistant 创建渠道，或者把渠道的智能体改为 Assistant 时，如果渠道的 `permissionMode` 为 null，就填入逐次确认。绑定的智能体是 Assistant 时，`ChannelPermissionMode.tsx` 显示关于执行命令的那句说明。`agent.json` 里自带的模式和 `ChannelMessageHandler.ts` 里没有模式时的取值都保持不变。
10. **文案、文档和测试。** 见下文。

### 文案、文档和测试

- 反馈出错提示（`settings.about.feedback.agent_error`）和诊断就绪提示（`agent.builtin.cherry_support.diagnostics.prepared`）写的是 Cherry Support，而实际回应的可能是 Assistant。把两者在所有语言里都改成中性说法。共用的反馈技能里也提到了当前的 Support 对话。只在 Support 上显示的文字保留。
- 渠道权限设置下方的说明是新增文案，每种语言都要有，按允许名单的四种情况各写一版。
- 更新 `docs/website/content/question-contact/ask.md`、`docs/website/content/advanced-basic/agent.md` 及其英文版，以及生命周期、工具审批和 app-state 参考文档。
- [划词智能体窗口 note](../../implemented/feature/2026-10-27-selection-agent-window.md) 写着会话路由会重建被删除的 Assistant。实现时要注明这部分已被取代。
- `composerPlaceholderLocalization.test.ts` 要求新用户数据里有 Support，必须修改。初始化、会话命令、反馈、划词、技能启动、智能体页面、智能体列表和市场的测试也会受影响。`builtinAgentCapabilities.test.ts` 目前断言 Assistant 在渠道里没有应用工具。新渠道的默认值需要用真实数据库测试 `AgentChannelService`，权限设置也需要测试。

### 交付顺序

| 顺序 | 内容 | 验收标准 |
| --- | --- | --- |
| 1 | 主进程：不重建、加回、只允许一个使用中的行、入口选择。同时包含三个调用方的提示和中性文案，这样任何版本都不会出现未处理的错误或错误的名称。 | AC4（Assistant 部分）、AC5 至 AC9、AC15、AC16 |
| 2 | 渠道：五个应用工具、新渠道的默认值，以及权限设置下方的说明。三者一起发布，这样默认值没到位之前，工具不会先开放。 | AC14、AC19 至 AC24 |
| 3 | 市场条目、新头像及其迁移 | AC10、AC13 |
| 4 | 界面放开删除，以及没有智能体时的页面 | AC11、AC12、AC18 |
| 5 | 新用户数据不再创建 Support，并补端到端测试和用户文档 | AC1 至 AC3、AC4（Support 部分）、AC17 |

先有加回的办法，再放开删除。Assistant 能接手反馈，并且它的新渠道已经使用更严格的默认值之后，才停止创建 Support。

### 与进行中的 PR 重叠

| PR | 重叠之处 |
| --- | --- |
| [#23575](https://github.com/CherryHQ/cherry-studio/pull/23575) | 在 `app_state` 里写标记，防止永久删除后重新创建。如果它先合并，就用它的标记代替初始化记录规则，并由加回操作清除标记。 |
| [#19777](https://github.com/CherryHQ/cherry-studio/pull/19777) | 在任务列表里隐藏内置智能体。涉及同一批列表组件和反馈对话框。 |
| [#26672](https://github.com/CherryHQ/cherry-studio/pull/26672) | 用初始化程序把两个智能体迁到另一个运行时。它不能创建新行。 |
| [#27705](https://github.com/CherryHQ/cherry-studio/pull/27705)、[#27924](https://github.com/CherryHQ/cherry-studio/pull/27924) | 在能力表、多语言文案、`AgentService` 和初始化注册表上有文本冲突。 |
| [#27417](https://github.com/CherryHQ/cherry-studio/pull/27417) | 改动渠道对话框和新渠道的保存方式。后合并的一方要确认，绑定时仍会使用默认值；用户选中 Assistant 之后再选的继承智能体设置，也仍会保留。 |
| [#18542](https://github.com/CherryHQ/cherry-studio/pull/18542) | 改动 `AgentChannelService` 和渠道表，很可能有文本冲突。 |
| [#29683](https://github.com/CherryHQ/cherry-studio/pull/29683) | 提议的新用户开场依赖 Cherry Assistant，新用户数据里仍然有它。 |
| [#29973](https://github.com/CherryHQ/cherry-studio/pull/29973) | 改动同一批核心文件。后合并的一方负责解决冲突，并确认“可删除”判断没有让 Personal Assistant 变得可以删除。 |

## 兼容性与迁移

不改动任何表或列。已有的智能体、会话、渠道和定时任务都不受影响，每个渠道的权限模式也不变。逐次确认是现有的取值，所以降级之后，新渠道仍会保持它。

头像迁移是一个新的一次性初始化程序，在 `DefaultAvatarUpgradeSeeder` 之后运行。只有同时满足以下条件，才会把头像改成 `cherry-ip:cloud`：角色是 Cherry Assistant，存储的头像恰好是 `cherry-ip:sprout`，并且没有上传图片。已归档的行也包括在内，这样恢复出来的 Assistant 也是新头像。

- 从 v2.2.10 之前升级、仍是 🍒 的用户数据会直接换成新头像，因为现有的升级程序读取的是当前默认值。
- 在那次升级已经执行过之后选的 🍒 是用户特意选的，予以保留。
- 本次迁移之后再选回小芽的，予以保留。
- 迁移之前就特意选了红色小芽的，会被换掉一次。这无法避免，用户可以再选回来。

降级不会损坏数据。旧版本可能在打开反馈时重建 Support，之后再升级时，它会作为已有的智能体保留下来。

## 验收标准

- AC1 — 新用户数据里列出的内置智能体只有 Cherry Assistant，使用新头像，重启后仍然如此。 (verification: Electron)
- AC2 — 升级后，两个智能体都有的用户数据仍然保留两个，会话、名称、模型和设置不变。没有 Support 的不会多出来。 (verification: unit)
- AC3 — Support 的角色清理、身份认领和改名对已有的行仍然有效，并且不会插入新行。 (verification: unit)
- AC4 — 归档、过期清理或永久删除之后，即使初始化程序的版本号提高，重启也不会让任何一个智能体回来。 (verification: unit)
- AC5 — Support 使用中时，反馈打开它的新会话，否则打开 Assistant 的新会话。已归档的 Support 不会被恢复。 (verification: unit)
- AC6 — 缺少入口所需的智能体时，反馈、默认划词操作和技能试用都会提示加回 Cherry Assistant。关闭提示不改变任何数据。确认后用原来的工作区或技能完成刚才的操作。 (verification: Electron)
- AC7 — 加回已归档的 Assistant 时，ID 和设置不变，随它归档的会话和它的定时任务按现有恢复规则恢复。 (verification: unit)
- AC8 — 没有任何行时，加回会按当前默认值新建一个 Assistant 和一个会话，从市场添加或从提示加回都是如此。并发请求之后，使用中的 Assistant 恰好只有一个。 (verification: unit)
- AC9 — 已有使用中的 Assistant 时，恢复另一个已归档的会被拒绝并说明原因，归档保持不变。 (verification: unit)
- AC10 — 市场里显示 Cherry Assistant，状态为“添加”或“已添加”，列表和详情里都能画出它的 Cherry 头像。使用 emoji 头像的模板外观不变。添加只需点一下，不经过向导。Cherry Support 不上架。 (verification: renderer)
- AC11 — 凡是能归档和永久删除其他智能体的地方，也能对 Assistant 和 Support 这样做。Doctor 和任何没有列为可删除的角色都不行。删除 Support 的确认框写明不能从市场加回。 (verification: renderer)
- AC12 — 对每个内置角色，默认模型分配、禁止自我配置和协作中的只读行为都不变。 (verification: unit)
- AC13 — 头像迁移只改变 Cherry Assistant 上没改过的红色小芽，包括已归档的。其他头像、上传的图片、Support 和聊天助手都不变，迁移后再选的小芽在重启后仍然保留。 (verification: unit)
- AC14 — 在渠道会话里，Assistant 开放与 Support 相同的五个应用工具，不开放宿主文件工具，也不开放创建或修改智能体的工具。默认设置下 `product_info` 和 `navigate` 可以执行，`diagnose` 和 `apply_setting` 被拒绝。`prepare_diagnostic_report` 在任何权限模式下都被拒绝。 (verification: unit)
- AC15 — 已有的 Support 保持封闭环境、沙箱、Shell 审批和无人值守时的拒绝规则。 (verification: unit)
- AC16 — 在所有语言里，两个智能体共用的提示都不写 Cherry Support。 (verification: renderer)
- AC17 — 中英文用户文档都只介绍一个 Cherry Assistant，并说明如何删除和加回。文档还要写明，放宽渠道权限之后，哪些人能读到诊断内容、能执行命令。 (verification: docs gate)
- AC18 — 没有任何智能体、也没有打开的会话时，工作页显示“还没有智能体”，并提供“从市场添加”和“新建智能体”。两者分别打开市场的智能体列表和现有的创建对话框，用任一方式添加智能体后，这个状态就会结束。智能体被删除后保留下来的会话仍然可以阅读。 (verification: Electron)
- AC19 — 渠道绑定到 Assistant 时，如果没有已保存的模式，就保存为逐次确认，创建时已绑定和之后才绑定都是如此。其他智能体的新渠道不保存模式。 (verification: unit)
- AC20 — 升级之后，每个已有渠道都保持原来保存的模式，null 也一样。在已经绑定 Assistant 的渠道上选择继承智能体设置，会保存为 null，之后只要不换智能体，编辑时就一直是 null。恢复备份和恢复已归档的 Assistant，都不会使用默认值。 (verification: unit)
- AC21 — 渠道改绑到 Assistant 时，保留已保存的模式。null 会变成逐次确认，用户为上一个智能体选过继承智能体设置，或者原来的模式不受 Assistant 的运行时支持时，也是如此。改绑到其他智能体时，与现在一样保留已保存的模式。 (verification: unit)
- AC22 — 渠道使用逐次确认时，`product_info` 和 `navigate` 在两种运行时上都能执行。Pi Durable 上拒绝所有 Shell 命令，Claude Agent 运行时上拒绝所有需要审批的 Shell 命令。 (verification: unit)
- AC23 — 渠道绑定 Assistant 期间，权限设置里有一句说明，写明谁能让它在这台电脑上执行命令。这句话随会话和用户两个允许名单变化，共四种情况，绑定其他智能体时不显示。 (verification: renderer)
- AC24 — 升级之前为 `diagnose` 或 `apply_setting` 保存的自动批准会保留，在 Assistant 的渠道里与在 Support 的渠道里一样生效。没有开启时，除非使用完全访问，这两个工具在渠道里都被拒绝。计划模式下，即使开启了也会拒绝。 (verification: unit)

## 风险

- 新用户的反馈对话没有 Shell 沙箱，还会加载用户自装的技能。报告审阅仍然有效，对已识别提交命令的审批在完全访问以外也仍然有效，但两者都发现不了藏在脚本里的提交。给 Assistant 加沙箱可以补上这个缺口，需要单独的 Spec。
- 已有的 Assistant 渠道，以及用户自己放宽了权限的新渠道，渠道允许的任何人都可以让 Assistant 执行命令策略允许的命令，而且没有沙箱。Support 会拒绝这些命令。现在就已经是这样，并不是这五个工具带来的。权限设置下方的说明会让用户看到这一点。
- 渠道改绑到 Assistant 时，会保留为上一个智能体选过的较宽模式。同样的模式在 Support 上从不允许执行 Shell 命令，在 Assistant 上则允许。一选中 Assistant，就会出现同一句说明。
- 在 Claude Agent 运行时上，逐次确认并不等于只读。那里的 Assistant 在新渠道里仍然可以编辑工作区文件，并执行一些只读命令。
- 用户可能删掉 Assistant 之后不知道去哪里找。三个入口、市场和没有智能体时的页面都能把它加回来。
- 聊天默认助手的英文名也是“Cherry Assistant”。市场条目必须让人一眼看出它是智能体。
- “可删除”判断和“受保护”判断以后可能不一致。要求每个角色都明确列出，漏掉时会直接报类型错误。
