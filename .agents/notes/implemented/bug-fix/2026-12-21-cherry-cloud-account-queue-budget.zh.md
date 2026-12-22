# Agent Note: Cherry Cloud 账号读取的超时预算从排到队首时开始计算

Status: implemented

[English](2026-12-21-cherry-cloud-account-queue-budget.md) | 中文

## 问题

`CherryCloudService` 通过同一个 `Sequencer` 依次执行模型同步和完整账号刷新。每次读取在进入队列时就开始 30 秒超时计时。Cherry Cloud 变慢时，读取可能在等待前面的读取时用掉大部分甚至全部预算，还没发出请求就已超时。

- 模型同步超时后，模型选择器一直显示"无可用模型"，直到渲染进程 60 秒后再次轮询。
- 完整刷新超时后返回 `aborted`，且不发布任何结果。订阅页的首次加载因此既没有数据也没有错误，一直显示"正在加载订阅用量"。
- 启动和通知流重连时，还会排入多次针对同一账号、模型目录和套餐的读取，给本已变慢的服务器增加负载。

## 决策

- 模型同步和完整刷新的 30 秒预算从排到队首时开始计算。服务停止、账号变化和调用方的取消信号仍会立即结束等待。可选的网关模型目录同样以这一时刻起算的截止时间为准，并在截止前结束。
- 如果某次完整刷新在模型同步请求之后完成，且属于同一会话代次，模型同步直接返回它的模型结果，不再重复读取账号和模型目录。
- 同一作用域的完整刷新调用方，如果在排队中的刷新开始前到达，就共享这次执行及其结果。这次执行的读取发生在所有这些请求之后，因此结果对每个调用方都足够新。刷新开始后才到达的调用方会排入新的一次执行。调用方的取消信号只结束它自己的等待；共享执行仍受自身预算和服务取消的约束。
- `useCherryCloudPlans` 把结果为 `aborted` 或 `failed` 的首次刷新视为错误，并自动重试一次。订阅页显示已有的失败状态和"重试"按钮，不再无限加载。

## 考虑过的替代方案

- 提高超时时间。排队等待仍会消耗更大的预算，连接失效时还会让后续每次读取等待更久。
- 不经过 `Sequencer`，并发执行读取。队列负责回执的顺序，并防止发布过期账号的数据。[归属 Spec](../../proposed/architecture/2026-11-08-cherry-cloud-ownership-convergence.md) 依赖这种顺序。
- 如果最近刚刷新成功，通知流重连时就跳过完整刷新。通知只有在同一连接内的完整刷新成功后才提交游标，跳过会破坏这一约定。合并排队中的刷新已经去掉了重复读取。
- 重启后保留上次的模型列表或套餐，或者在可用性检查无法完成时仍放行聊天请求。两者都会放宽"未知事实不可用"的规则，需要单独做产品决策。

## 影响

- 一次排队的读取仍可能排在多次读取之后。前面每次读取都受各自 30 秒的约束，因此总等待时间受队列深度限制。
- 离开的调用方不再中止共享刷新的 HTTP 读取，这些读取最多持续 30 秒。
- 发布的回执带有排入这次执行的调用方的原因。渲染进程代码不会根据回执原因分支。
- Cherry Cloud 变慢时，首次成功读取仍会延迟。本次改动只是让客户端不再丢弃本来能及时到达的响应，也不再重复相同的读取。

## 验证

- Regression — `CherryCloudService.test.ts`"behind a slow Cloud"：每次 Cloud 响应延迟 20 秒时，排在失败刷新之后的模型同步仍能返回模型，排在失败同步之后的完整刷新仍能刷新套餐。改动前这些情况会超时或返回 `aborted`。
- Regression — `CherryCloudService.test.ts`"answers a model sync from the refresh that ran ahead of it in the queue"：模型同步复用刷新结果，模型目录只读取一次。
- Regression — `CherryCloudService.test.ts`"reads once for full refreshes that queue up before one starts"：三个排队的调用方只产生一次套餐读取，被中止的调用方返回 `aborted` 且不影响其他调用方。
- Regression — `SubscriptionSettings.test.tsx`"when Main abandons the first refresh"：首次刷新返回 `aborted` 时显示失败状态和"重试"按钮，自动重试一次后加载出套餐。
