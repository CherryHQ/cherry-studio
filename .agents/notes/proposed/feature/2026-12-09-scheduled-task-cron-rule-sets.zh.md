# Agent Note: 一个调度挂多条 cron 规则

Status: proposed

[English](2026-12-09-scheduled-task-cron-rule-sets.md) | 中文

## 问题

一个 job 调度只有一个 trigger，一个 cron trigger 只有一条表达式。cron 的各个字段会两两组合，所以一条表达式没法只在 09:00 和 18:30 运行：分钟 `0,30` 配小时 `9,18`，09:30 和 18:00 也会运行。工作日 09:00、周末 11:00 也写不出来。唯一的办法是再建一个任务：提示词和设置要重复一遍，改了一份另一份不会跟着变，两边的结果也分开。智能体的 `cron` 工具只接受一条表达式，所以让智能体「9 点和 18:30 各跑一次」，它会建出两个 job。

[#26739](https://github.com/CherryHQ/cherry-studio/issues/26739) 把工作分成两部分：Part 1 让一个调度挂多条 cron 规则，任务表单保持不变；Part 2 设计用户怎么编辑这些规则。本 Spec 只覆盖 Part 1。

## 提案

*Trigger。* `CronTriggerSchema` 把 `expr: string` 换成 `exprs: string[]`，至少一条表达式，不允许重复。`timezone` 和 `limit` 留在 trigger 上，对整组规则生效。间隔和单次 trigger 仍然只有一条规则：它们表示经过的时长或某一个时刻，和日历规则组合起来没有明确含义。`triggersEqual` 按顺序比较两个列表。字段改名后，编译器会标出每个原本只读一条表达式的调用方。

*存储。* `job_schedule.trigger` 仍是存 JSON 的 text 列，表结构不需要 DDL 变更。`JobScheduleService` 写入任何 cron trigger 都用 `exprs`。读取时也接受现在的 `{ "kind": "cron", "expr": … }`，转成只有一项的 `exprs`。这一列的 `$type` 同时标注两种形式，所以漏掉这一步转换的读取会被编译器拒绝。不加改写现有行的迁移：已存储的行会保持 `expr`，直到下次保存它的 trigger。没有其他代码读这一列或查询其中的 JSON 字段，所以只有 `JobScheduleService` 会看到旧形式。

*调度。* `SchedulerService` 用自己的一个计时器运行每个 cron 调度，不论规则有一条还是多条：

- Croner 继续负责计算时间。每条规则各建一个不带回调的 `Cron` 实例，这样的实例不会挂计时器，`validateTrigger` 现在就是这样构造的。调度的下次运行时间是所有规则在 trigger 时区下最早的那次。
- 计时器到点后，回调运行一次，计时器再从当前时间重新计算。所以同一时刻到期的多条规则只运行一次。五段式表达式都在整分钟到期，所以这就是 #26739 里说的「同一分钟」。
- 计时器每次最多等 30 秒，然后重新读取系统时间，和 Croner 一样。计时器按经过的时长计时，这个时钟在系统睡眠时可能停走，所以一次长时间等待会在唤醒后晚好几个小时才触发。睡眠期间错过了到期时间的调度，会在唤醒后 30 秒内只回调一次，和现在单个 Croner 实例的行为一样。这次迟到的触发跑不跑由任务层决定：对 `skip-missed` 的调度，`JobManager` 会丢掉它（[#27552](https://github.com/CherryHQ/cherry-studio/pull/27552)）。
- `limit` 按整个调度的运行次数计数。调度暂停时到期的、或者上一次回调还没结束时到期的，都跳过且不计数，恢复后也不补跑。Croner 10.0.1 的行为不同：任务之前运行过的话，它会在 `resume()` 后 30 秒内补跑一次错过的到期时间；[job 概览](../../../../docs/dev/references/job-and-scheduler/overview.md)写明错过的 cron 触发会被跳过，调度器现在与此一致。
- `pause`、`resume`、`triggerNow`、`getNextRun` 的约定不变。`triggerNow` 运行一次回调，不受暂停和次数限制，和 Croner 的 `trigger()` 一样。`getNextRun` 返回最早的下次运行时间，次数用完后返回 `null`。

`JobManager` 的行为不需要改。它本来就把一个调度 id 当成一个调度，每次运行后持久化调度器给出的下次运行时间，补跑也依据这个持久化的值，所以补跑看到的就是最早的那条规则。它注释里引用 Croner 内部实现的地方改为引用调度器的约定。

*校验。* trigger 的 schema 拒绝空列表和重复的规则。`validateTrigger` 在 trigger 的时区下逐条检查规则。任何一条无法解析或没有未来的运行时间，整个 trigger 都会被拒绝，报错里写明是哪一条。

*智能体 `cron` 工具。* `cron` 改为接受表达式列表，仍然接受单个字符串，按一项的列表处理。`add` 只建一个 job；`update` 带 `cron` 时替换这个 job 的整组规则。`list` 本来就返回存储的 trigger，现在会显示每一条规则。

*任务表单和摘要。* Part 1 不改界面：

- `triggerToFormState` 和 `getTriggerSummary` 读第一条规则，所以表单、任务列表、任务卡片和智能体资料页的活动区显示的都是它。
- 不碰频率直接保存时不发送 trigger，和现在一样，所有规则都保留。
- 把频率改成另一个 cron 频率时，只替换第一条规则，其余保留；后面如果有和新的第一条相同的规则，就去掉它。
- 改成间隔或单次频率时，替换全部规则。
- 删除渲染端自己的 `triggersEqual` 副本，改用共享的那个。

*远程任务 API。* 线上格式不变。`TaskTrigger.expr` 给出第一条规则，`nextRunAt` 本来就是所有规则中最早的运行时间。向远程客户端展示所有规则属于 Part 2。[远程任务 API Spec](2026-11-12-remote-task-api.md) 会补上这条投影规则。

## 备选方案

- **每个任务一条 iCalendar RRULE，而不是一组规则。** 一条 RRULE 靠 `BYSETPOS` 可以在同一组日子里表达多个时间：python-dateutil 把 `FREQ=DAILY;BYHOUR=9,20;BYMINUTE=0,30;BYSETPOS=1,-1` 展开成 09:00 和 20:30，从中午开始也对。不同日子用不同时间时，就得用 `FREQ=WEEKLY`，在整周的候选里按位置挑。工作日 09:00、周末 11:00 要写成 `BYSETPOS=1,3,5,7,9,12,14`；`DTSTART` 是周二时，python-dateutil 从不完整的第一周开始数，第一个周六跑在了 09:00。智能体写出的组合规则要挑几十个位置，改一个时间所有位置号都要重排。RRULE trigger 还需要新的库和新的计时路径，而 cron 仍要为现有数据保留。如果以后有人要「每 N 周」，仍然走 RRULE 这条路。
- **每条规则一个 Croner 实例，共用回调。** Croner 的 `protect` 和 `maxRuns` 是每个实例各自的，所以共享的运行标记和共享的次数限制还是得在外面包一层状态。同一时刻到期的规则会回调两次，除非外层按时间去重；睡眠之后，每条规则醒来都会各自补跑一次。
- **单条规则继续用 Croner 自己的计时器，多条规则才用新计时器。** 现有调度的计时器不变，但暂停、次数限制和防重叠要有两份实现并保持一致。现有的 `JobManager` 暂停测试用假计时器驱动单条规则的 cron（包括次数限制），已经覆盖新计时器在单条规则下的行为。
- **让 Croner 支持多个模式的并集。** Croner 10.0.1 没有这样的 API。要替换的只是一个很小的计时器，Croner 仍然负责日期计算。
- **加一个迁移，把所有 cron 行改写成 `exprs`。** 这样读取时就可以不再认 `expr`。和[本地运行时 ACP 决定](../../implemented/architecture/2026-12-07-local-runtime-acp-encapsulation.md)一样，旧数据由读取边界上的别名处理，为此改写每个用户数据库里的 JSON，升级风险不值得。
- **单条规则的 cron 继续写 `expr`。** 这样旧版本仍能读出这个版本写入的单条规则任务。本 Spec 不保证旧版本能在新版本写过的数据库上运行，保留这种形式会让两种写入格式一直并存，没有结束的时候。
- **保留 `expr` 作为第一条规则，另加一个可选的其余规则列表。** 调用方都不用改，而这正是问题：每个读 `expr` 的地方都会悄悄忽略其他规则，第一条规则也有了 Part 2 不想要的特殊地位。
- **同一分钟内的运行合并成一次。** 这和 #26739 的措辞一致，但单条秒级规则在同一分钟内的多次运行也会被合并；`JobManager` 的测试就调度了 `* * * * * *`。合并同一时刻到期的运行，对五段式表达式来说结果相同。

## 验收标准

- AC1 — cron trigger 接受一条或多条互不相同的表达式，共用一个时区和次数限制；注册或更新调度时，空列表、重复的表达式、没有未来运行时间的表达式都无法通过校验。 (verification: unit, owner: this PR)
- AC2 — 带 `0 9 * * *` 和 `30 18 * * *` 的调度每天在 09:00 和 18:30 运行，下次运行时间报告较早的那个待运行时间，两条规则在同一时刻到期时只运行一次。 (verification: unit, owner: this PR)
- AC3 — 系统时间越过多个到期时间、而计时器没有走（比如系统睡眠）时，调度器在 30 秒内只回调一次，调度的下次运行时间移到当前时间之后。 (verification: unit, owner: this PR)
- AC4 — `limit` 统计所有规则的运行次数；暂停期间任何一条规则到期都会被跳过、不计数，恢复后也不补跑；上一次运行还没结束时到期的会被跳过；暂停时 `triggerNow` 照样运行且不计数；次数用完后下次运行时间是 `null`。 (verification: unit, owner: this PR)
- AC5 — 经由 `JobManager`，多规则调度持久化所有规则中最早的下次运行时间，启动补跑读取的就是这个值；立即运行只生成一个 job；一次自然触发生成一个 job，并把持久化的下次运行时间移到下一条规则的时间。 (verification: unit, owner: this PR)
- AC6 — cron 调度不论有一条还是多条规则，都用 `exprs` 存储；已存储的 `{ "kind": "cron", "expr": … }` 读取后是只有一项的 `exprs`，下次保存它的 trigger 时改写成 `exprs`。 (verification: 使用生产迁移的 unit, owner: this PR)
- AC7 — 智能体 `cron` 工具用多条表达式只建一个 job，仍然接受单个字符串，更新时替换整组规则，列出时显示每一条规则。 (verification: unit, owner: this PR)
- AC8 — 对多规则任务，表单和所有任务摘要显示第一条规则；不碰频率直接保存时不发送 trigger；改成另一个 cron 频率时只替换第一条规则；改成间隔或单次频率时替换全部规则。 (verification: renderer unit, owner: this PR)
- AC9 — 对多规则任务，远程任务 API 把第一条规则作为 `expr` 返回，把所有规则中最早的运行时间作为 `nextRunAt` 返回。 (verification: unit, owner: this PR)
- AC10 — 在开发构建里让智能体建一个每天 09:00 和 18:30 运行的任务，结果是一个带两条规则的任务，下次运行时间是较早的那个待运行时间。 (verification: Electron, owner: this PR)

## 风险

- 所有 cron 调度，包括每天清理回收站这样的内部调度，都从 Croner 的计时器换到调度器自己的计时器。单条规则的行为由现有 `JobManager` 的暂停和次数限制测试以及新的调度器测试覆盖；这些测试覆盖不到的 Croner 计时细节仍可能不同。「调度」一节说的 `resume()` 后补跑是目前发现的唯一差异，是有意的。
- 旧版本读不了这个版本写入的 cron trigger，单条规则的也不行。它会退回 once-at-epoch 兜底 trigger：任务在启动时跑一次，然后停止。降级不在范围内，接受这个风险。
- 在 Part 2 之前，表单、任务列表、任务卡片和远程客户端都只显示第一条规则，所以一个也会在 18:30 运行的任务可能显示为「每天 09:00」。它的下次运行时间仍然正确。
- 在 Part 2 之前，用户在表单里看不到、也删不掉其余规则。只有改成间隔或单次频率才会清掉它们。
