# Agent Note: 通知中心抽屉与任务结果展示

Status: implemented

[English](2026-10-29-notification-center-redesign.md) | 中文

## 问题

通知入口应与 [#23043](https://github.com/CherryHQ/cherry-studio/pull/23043) 的账号区域保持一致。已关闭的 [#21772](https://github.com/CherryHQ/cherry-studio/pull/21772) 和 [#21884](https://github.com/CherryHQ/cherry-studio/pull/21884) 包含可复用的通知存储、公告拉取和任务结果逻辑。但它们的顶部弹出框、数字角标、分类标签和详细任务条目不符合目标界面。旧 PR 保持关闭，新实现 PR 复用其中相关改动。

用户需要一个安静的收件箱、容易找到的未读提示，以及“谁完成了、谁失败了”的简短信息。详情应在原对话或任务页面查看。用户回到应用时，也应刷新官方公告，并避免并发请求。

## 决策

### 交付与职责

依赖链为 `#23043 → Spec → notification center → task results`。本设计 PR 只改文档。两层实现均需先获得当前设计稿版本的批准。中间层保持文档为 proposed；最终层为全部 AC 记录实际证据后，再将中英文和配对记录一起移到 implemented。

| 层级 | 职责 | 验收条件 |
|---|---|---|
| 通知中心 | 入口、未读圆点、抽屉、统一列表、已有通知存储和官方公告 | AC1–AC10 |
| 任务结果 | 紧凑任务展示、运行结果、送达规则和结果跳转 | AC11–AC14 |

账号菜单行为仍由[账号菜单缓存与交互](../../archived/bug-fix/2026-10-29-account-menu-cache.md)说明。本方案在该体验旁增加通知入口，不重新设计账号操作。

已批准的实现将业务生产者与投递职责分开。`ConversationNotificationService` 拥有 AI 完成、非成功结果和审批订阅；`UsageBudgetNotificationService` 拥有用量订阅、每日阈值和预算周期。两者均依赖 `NotificationService`。后者负责通知偏好、前台策略、持久化调用和投递，在 WhenReady 服务中只依赖 `ConversationNavigationService`。`notificationActivation.ts` 负责目标校验与导航。`NotificationRecordService` 继续拥有持久化记录和结果消费职责。

定时任务结果通过既有、受等待的 `agentTaskJobHandler.onSettled` 钩子交给 `agentTaskNotification.ts`。适配器读取已提交终态的 job 和 schedule，再向 `NotificationService.publishTaskResult` 提供完整结果。明确的 `AgentTaskOutput.kind` 区分 `executed` 与 `skipped`；已完成但跳过执行的运行不产生成功通知。Stream 的完成与非成功事件都遵守注册时捕获的结果 owner，即使其 listener 已被移除。普通会话成功保留 turn/batch 身份，非成功结果保留 attempt 身份。

`AgentJobsService`、`AutoBackupService` 和 `AppUpdaterService` 声明通知依赖。JobManager 保持通用，并沿用退出时等待结算的既有机制；不增加通知专用依赖或新事件总线。通知订阅停止后仍可调用结果持久化，而 BeforeReady 数据服务在 stop 期间仍可用。退出时限和原生投递失败的限制仍然存在；本次不引入崩溃重放、outbox 或 OS 投递恰好一次保证。

### 入口与未读提示

- 移除侧栏中独立的设置和通知按钮，设置仍通过已有用户菜单进入。通知入口是用户菜单中的“通知”条目，左侧为铃铛，右侧为箭头；顶部标签栏不再保留独立通知入口。
- 共享未读数大于零时，在用户头像入口和“通知”条目中箭头之前各显示一个小红点，不显示数字角标。打开用户菜单或通知面板不标为已读；阅读、全部已读和删除通知后，通过已有未读数 owner 同步更新两个红点。
- 完整侧栏、图标侧栏以及隐藏侧栏临时展开时，共用同一个用户菜单通知入口和同一抽屉，不能重复挂载抽屉或未读订阅。
- 保留通知入口与未读状态的无障碍标签，未读条目的标题保持明亮加粗，并保留无障碍未读说明，不显示可见的“未读”标签；已读标题使用灰色正常字重，正文保持可读。复用已有未读数 API 和 provider 状态，不增加另一份计数或请求 owner。

### 左侧抽屉

复用现有 [Drawer 基础组件](../../../../packages/ui/src/components/primitives/drawer.tsx)。增加可选的遮罩控制，默认保持现有行为。通知抽屉使用非模态模式，不显示暗色蒙版；其他使用方保持原样。

抽屉从左侧滑出，覆盖内容，不改变聊天布局宽度。侧栏可见时，抽屉左边界跟随侧栏右边缘。侧栏隐藏时，从窗口左边缘展开。窗口顶部操作按钮保持可用。默认宽度为 384px，不能超过可用内容宽度。滑出动画裁切在侧栏边界内，不能覆盖侧栏。圆角与相邻内容面板一致，为 12px。头部保持可见，列表独立滚动并延伸到抽屉底部。

头部显示通知标题、全部已读和收起面板图标。收起图标与单条通知的 X 删除图标区分。通知删除的悬浮提示和无障碍标签固定为“删除该通知”。不显示底部区域或历史保留提示，已有的 30 天数据保留规则保持不变。点击“通知”后关闭用户菜单并打开抽屉。焦点交给抽屉时，阻止用户菜单自动回焦头像，避免刚打开的抽屉立即被关闭。外部交互或 Esc 关闭抽屉。外部点击可以继续作用于下方控件，不设置透明的模态阻挡层。打开时将焦点移入抽屉。通过键盘关闭后，焦点返回当前可见的用户头像入口；侧栏布局变化后也遵守该规则。遵守系统的减少动态效果偏好。

每个主窗口只拥有一个抽屉，以及一份打开状态和指定通知状态。用户菜单通知入口和头像未读提示共用这份状态。`notification.open` 事件打开同一个抽屉，并显示指定记录，不重复插入记录，也不打乱时间顺序。抽屉打开期间切换布局时，只调整位置，不重置列表。打开账号菜单通过正常的外部交互关闭抽屉。

### 统一通知列表

删除全部、系统、用量和官方标签，以及对应筛选状态。请求现有分页列表时不传分类参数，继续按创建时间倒序显示。不增加替代性的分组标题或分类标签。内部分类和分类设置开关仍用于送达规则。

保留分页、加载更多、全部已读、单条关闭、加载状态、空列表、加载失败重试和目标不可用提示。仅打开抽屉不标记已读。沿用当前激活规则：内容型通知展开时标记已读；任务通知通过激活操作标记已读并跳转。关闭单条通知不能同时触发激活或展开。关闭按钮与信息放在同一区域，不单独占用贯穿条目高度的一列。主名称、正文和时间沿同一左边界对齐，不再为图标单独预留一列。系统、用量、官方公告及定时任务的类型图标放在右下角，与左侧时间同一行并弱化显示；智能体和助手头像紧跟来源名称。展开的版本详情及公告链接沿同一内容边界对齐。未读圆点不能挤动内容。

官方公告继续按原文显示为纯文本，并保留换行。折叠时显示渐隐预览，展开时在原条目显示全文，不添加第二份正文。已有的可选 HTTPS 原文链接仅在展开后显示。API 公告不拼造原文地址。版本说明继续使用 Markdown，并保留已有更新操作。备份和用量通知保留有意义的内容。

### 紧凑任务条目

智能体、助手和定时任务统一使用紧凑布局，覆盖成功批次，以及失败、取消或中断结果。此改动只作用于抽屉。应用内即时提示、操作系统通知及其送达设置保持现有展示方式。

| 条目 | 图标 | 主名称 | 结果 |
|---|---|---|---|
| 智能体 | 智能体头像 | 智能体名称 | 成功时显示简短回复预览；其余显示已完成、失败、已取消或已中断 |
| 助手 | 助手头像 | 助手名称 | 成功时显示简短回复预览；其余显示已完成、失败、已取消或已中断 |
| 定时任务 | 任务图标 | 定时任务名称 | 已完成、失败、已取消或已中断 |

只显示图标、主名称、结果和时间。每条只显示一个身份图标，不再附加通用分类图标。通过现有实体 API 读取身份；读取不到时，先使用有效的已有身份或名称快照，再回退到默认来源名称和图标。来源被删除时，条目仍需显示。不能解析展示文案来还原身份。

智能体和助手成功时显示已有的简短回复预览，去掉会话名前缀。保留原先的预览长度和渐隐；没有回复时回退到已完成。定时任务仍显示状态。隐藏会话标题、错误详情、耗时和成功批次数量。存储中的这些值保持不变，供目标页面和其他通知展示使用。长名称截断，悬停或聚焦时可查看全文。当天记录显示本地时间，较早记录显示简短本地日期和时间；不显示时间悬浮提示，但为辅助技术保留完整时间戳。失败、取消和中断仍显示状态文字，不能只靠颜色区分结果。失败和中断可以使用已有错误色，但不将整张卡片染色。

点击任务条目沿用已有跳转规则：消息锚点定位到对应消息，明确的末尾目标打开末尾，锚点不存在时等待历史加载后回退到末尾。定时任务结果打开详情，并展示已保存的错误摘要。目标不存在或已删除时，提示不可用，不创建替代会话。

### 官方公告刷新

保留所有服务就绪后等待五秒的启动检查。每轮结束后（包括失败轮次），重新随机选择 27–33 分钟的间隔（三十分钟 ±10%）。应用在后台时继续检查。从后台切回前台时，距离上一轮开始至少五分钟才立即检查；失败轮次也计入冷却。切换应用语言仍取消旧会话并立即检查。启动时首次获得焦点不算额外切换；在 Cherry Studio 内部切换窗口、标签、账号菜单或通知抽屉，也不算应用切回前台。

在主进程观察焦点，并按整个应用汇总状态。只有从没有 Cherry Studio 应用窗口获得焦点，变为某个窗口获得焦点时，才请求检查。合并内部窗口交接期间短暂的失焦和聚焦事件。不能让每个渲染窗口各自拥有轮询计时器或网络请求。

定时和前台触发共用一个请求入口。已有一轮拉取时，由该轮满足新触发，不并发，也不排队追加一轮。前台检查开始时替换待执行的定时检查。每轮结束后，使用新的随机间隔安排下一次检查。五分钟冷却内的前台切换不请求、不排队，也不推迟已有定时检查。偏好重新配置保留冷却时间；明确切换语言可绕过冷却。

关闭公告开关或停止服务时，移除焦点订阅，取消请求和计时器，并使旧会话失效。旧结果不能写入通知，也不能重新安排计时器。重新开启时，沿用已有启动调度和最近历史补入规则。

保留公开接口 `https://api.cherry-ai.com/api/announcements` 和 Electron `net.fetch`。社区版客户端（包括海外版与中国版）统一请求 `product=community`，Windows/macOS/Linux 分别映射为 `windows`/`macos`/`linux`。读取当前 `app.language` 偏好（缺失时使用应用语言）：中文语言请求 `language=zh`，其他语言请求 `language=en`。接口只返回对应语言的一份 `title/content`，不返回双语对象，缺少该翻译的公告不返回。语言变化时取消旧请求并立即刷新新语言，不创建第二个轮询 owner。持久化前校验产品、平台、语言及带时区的 RFC3339 时间戳。本次不接入企业版与移动版客户端。

不发送登录、签名或管理端凭证。每轮从 offset 零开始，每页 100 条，每次请求超时 15 秒，只接收最近 30 天的公告；恰好处于保留期边界的记录按过期处理。遇到已有记录不能停止分页。遇到过期记录、到达总数或返回空页时停止。事件键 `announcement:api:${JSON.stringify([id, published_at])}` 保留 `published_at` 原始字符串和小数秒；转换后的时间只用于排序和保留期。线上修正或语言变化时原位更新同一本地记录的标题、摘要和全文，保留已读、隐藏状态及通知标识；完全相同的重复内容不发出数据变更。服务端下线保留本地历史，使用新时间重发则产生新事件。失败结束本轮，保留已保存的历史；后续轮次重试未保存记录。

### 复用与兼容

复用已关闭实现中的单一通知表、列表／详情／已读 API、偏好设置、SQLite 去重、调度器和导航。本方案不在该通知表之外增加数据表，不新增 DataApi 路由、依赖或企业版识别。内部通知分类和设置保留。迁移旧代码时，所需通知表迁移必须接在已核对的底座迁移之后生成，不能恢复已失效的草稿迁移编号。

保留已有任务结果契约：终态监听器执行完毕或任务最终状态提交后，才发布持久结果；保留稳定结果标识，并将消费标记与可选通知一起持久化。定时任务拥有发布权，避免流事件和任务事件重复通知。等待审批不算失败；确认的用户停止按取消处理，其他中断不能误报为成功。前台成功保持静默；已有已读状态、后台通知和声音规则保持不变。不恢复上下文容量提醒，不增加任务看板耦合、终态事件重放或崩溃恢复。

### 验证方式

设计 PR 只运行文档、翻译配对和定向格式检查。这些检查不代表产品行为已实现或已验收。每层实现运行明确指定文件的已有测试，以及覆盖本层 AC 的回归测试；再执行受影响的类型、lint、翻译检查，并在 Windows 开发窗口检查浅色和深色主题。持久化使用真实 SQLite 夹具，拉取使用可控焦点事件，抽屉内容使用本地夹具。不创建线上公告。如实报告原生平台和真实提供商验证的限制。

## 考虑过的替代方案

- 保留顶部弹出框和数字角标：仍会保留分离的入口和本设计要减少的视觉干扰。
- 使用右侧抽屉、暗色模态蒙版或挤压布局的面板：与已选择的左侧、非模态交互不符。
- 保留分类标签或改成分组：仍要求用户先选择类别，而非浏览一个有序收件箱。
- 每条保留详细错误和耗时：削弱来源与结果的重点；详情仍可在目标页面查看。
- 同时精简即时提示和系统通知：超出了仅调整抽屉的范围。
- 每个渲染窗口聚焦都拉取，或增加第二套公告缓存：造成重复管理，并削弱取消和去重保证。
- 将全部实现合成一个 PR：不符合通知中心与任务结果接线分成两层的要求。

## 验证

- AC1 — `src/renderer/components/UserAccountPanel.tsx`、`src/renderer/components/app/Sidebar.tsx` 与 `src/renderer/components/layout/ShellTabBarActions.tsx` 将通知入口移入各形态侧栏共用的用户菜单并移除顶部铃铛；由 `src/renderer/components/app/__tests__/Sidebar.test.tsx` 与 `src/renderer/components/layout/__tests__/ShellTabBarActions.test.tsx` 覆盖。
- AC2 — `src/renderer/components/UserAccountPanel.tsx` 与 `src/renderer/components/NotificationCenter.tsx` 仅展示小红点不显示数字角标，并保留未读/已读视觉与无障碍状态；由 `src/renderer/components/__tests__/NotificationCenter.test.tsx` 覆盖。
- AC3 — `src/renderer/components/NotificationCenter.tsx` 与 `packages/ui/src/components/primitives/drawer.tsx` 实现遵守侧栏边界的非模态左侧覆盖抽屉；由 `src/renderer/components/__tests__/NotificationCenter.test.tsx` 覆盖。
- AC4 — `src/renderer/components/NotificationCenter.tsx` 与 `src/renderer/components/UserAccountPanel.tsx` 处理菜单到抽屉的焦点交接、Esc/外部关闭与单窗口单抽屉所有权；由 `src/renderer/components/__tests__/NotificationCenter.test.tsx` 覆盖。
- AC5 — `src/renderer/components/NotificationCenter.tsx` 与 `src/main/data/api/handlers/notifications.ts` 渲染无分类标签的单一按时间倒序列表；由 `src/renderer/components/__tests__/NotificationCenter.test.tsx` 覆盖。
- AC6 — `src/main/data/services/NotificationRecordService.ts` 与 `src/renderer/components/NotificationCenter.tsx` 保持打开抽屉不改已读状态并在 SQLite 持久化激活、全部已读与关闭；由 `src/main/services/__tests__/NotificationService.test.ts` 与 `src/renderer/components/__tests__/NotificationCenter.test.tsx` 覆盖。
- AC7 — `src/renderer/components/NotificationCenter.tsx` 按纯文本原位展开展示公告并保留版本说明 Markdown 与更新操作；由 `src/renderer/components/__tests__/NotificationCenter.test.tsx` 覆盖。
- AC8 — `src/main/services/OfficialAnnouncementService.ts` 实现启动延迟、27–33 分钟随机后台轮询、5 分钟前台冷却及切换语言立即刷新；由 `src/main/services/__tests__/NotificationService.test.ts` 覆盖。
- AC9 — `src/main/services/OfficialAnnouncementService.ts` 在触发间共享单次在途拉取并作废已取消/停止会话；由 `src/main/services/__tests__/NotificationService.test.ts` 覆盖。
- AC10 — `src/main/services/OfficialAnnouncementService.ts` 与 `src/main/data/services/NotificationRecordService.ts` 实现 `product=community`、平台/语言映射、30 天保留期、原始 `published_at` 去重与原位修正更新；由 `src/main/services/__tests__/NotificationService.test.ts` 覆盖。
- AC11 — `src/renderer/components/NotificationCenter.tsx` 与 `src/renderer/components/NotificationTaskIdentity.tsx` 渲染带身份回退的紧凑智能体、助手与定时任务条目；由 `src/renderer/components/__tests__/NotificationCenter.test.tsx` 覆盖。
- AC12 — `src/main/services/notificationActivation.ts` 与 `src/renderer/components/NotificationCenter.tsx` 保留消息/末尾跳转、缺锚点回退与已删除目标提示；由 `src/main/services/__tests__/NotificationService.test.ts` 覆盖。
- AC13 — `src/main/services/ConversationNotificationService.ts`、`src/main/services/UsageBudgetNotificationService.ts` 与 `src/main/ai/agents/agentTaskNotification.ts` 仅从权威终态发布一次结果并避免定时任务重复通知；由 `src/main/services/__tests__/NotificationService.test.ts` 覆盖。
- AC14 — `src/main/services/NotificationService.ts` 与 `src/main/data/services/NotificationRecordService.ts` 保留前台静默、送达与声音偏好及已消费结果持久化；由 `src/main/services/__tests__/NotificationService.test.ts` 覆盖。

## 影响

- 修改共享 Drawer 可能影响其他界面。新的遮罩选项必须保留原有默认值；通知抽屉不仅外观无蒙版，行为上也必须是非模态。
- 侧栏悬停、布局变化和多窗口可能产生重复界面实例或误判前台切换。必须明确验证这些切换；`RuntimeActivityService` 管理阻止休眠的持有状态，不代表应用是否在前台。
- 紧凑条目减少了上下文，多个会话使用同一个智能体时尤其明显。这是明确接受的取舍；保留目标跳转和可访问的完整名称，不恢复已隐藏的摘要。
- 已关闭 PR 的测试和旧开发资料只代表历史证据。需要重新核对底座和迁移链，保留旧资料并使用隔离夹具；文档检查通过不代表实现验证通过。
