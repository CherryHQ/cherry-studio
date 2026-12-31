# Agent Note: Cherry Cloud ownership 收敛

Status: implemented

[English](2026-11-08-cherry-cloud-ownership-convergence.md) | 中文

## 问题

订阅栈已合并至 `b22aae1dd46d2cacae5c35dba95412a4420e42ab`。登录、订阅点击、刷新、选择器销售项、排队发送和原生错误恢复存在重叠的协调路径。延迟回调可能重复结算一次登录，旧点击可能覆盖新点击，Chat 排队项可能按编辑器当前模型判断。

用户已授权按之前讨论的架构实施，并选择保持业务合同和外部协议、允许修复已确认缺陷。本说明记录该范围；proposed 状态不代表已获 GitHub Spec 审批，也不代表验收已完成。

## 决策

### 所有者与依赖

保留 `CherryCloudService` 作为主进程凭证、登录终局、账号代次、HTTP 事实、刷新发布和订阅操作的所有者。渲染进程只发送一个订阅命令。跨窗口的并发点击复用已有的进行中操作；首次获准的请求决定该操作结算前的发送窗口。登出时释放该操作，使新账号无需等待旧浏览器调用；旧操作的迟到完成不能释放替代它的新操作。主进程在打开受信任账户门户前立即校验当前账号作用域和受管发送窗口。关闭该发送窗口会阻止门户打开，但不取消其他调用者共享的登录。

使用已有 `Sequencer` 串行执行完整账户刷新，每个调用者获得自己的类型化结果。发布一份包含作用域、本地序号、各端点新鲜度和来源的收据。轻量 provider 授权独立于销售套餐刷新。通知仅在同连接、同作用域的刷新成功后推进 cursor。渲染 hooks 投影收据，不再重新请求独立镜像，也不按经过时间猜测通知来源。

通用模型选择器不感知 Cloud 套餐和登录。Cloud 组合提供真实模型的展示和独立动作行。销售项不能被当作模型选择、置顶或发送。保留过滤、键盘导航、虚拟化以及 general/agent 差异。

待发队列拥有草稿、顺序和提交交接，不负责额度建议，也不因账号变化而唤醒。Chat 提交各排队 payload 捕获的目标。排队的新 Agent turn 在启动时解析最新 Agent 配置；活动 turn 保留已捕获目标。未被接收的提交保留草稿；已被接收的提交离开队列，后续执行失败由会话管理。已有 provider 权益检查和服务端在实际请求时的额度判断仍具权威性。额度恢复不会触发自动重提。未来若实现恢复续发，必须由显式注册的定时任务进入现有提交链路；本次不新增这类任务。

可移植 Claude adapter 拥有已验证的 live/archive 原生拒绝事实。产品代码装饰事实，不从消息文字推断错误。不引入全局订阅 manager、第二个会话所有者 或新数据库表。

### 保留范围与有意修正

保留 PKCE/state/loopback 校验、请求签名、先持久化凭证再发布 session、token-refresh single flight、waiter 取消、本地优先登出、重试/idempotency 规则及 quota-refusal floors。其中 quota-refusal floors 已由 [额度拒绝修复](../../archived/bug-fix/2026-11-16-cherry-cloud-quota-refusal-snapshot.md) 取代：只有某个窗口的已结算用量达到上限时，额度池才视为耗尽。保留 HTTP 方法、路径、query/body 字段与响应解析；公共套餐和账户套餐 DTO 仍保持区分。保留模型行身份、active/upcoming 语义和版本差异。

有意修正包括登录只结算一次、跨窗口只有一个进行中的订阅操作、阻止过期账号门户和收据、通知刷新失败可重试、排队提交不受编辑器额度状态影响、区分 quota 与普通限流、动态 Free 过滤准确，以及套餐未知时不伪造未订阅。这些修正必须有代码反例和合同测试。

### 验证边界

以上合并提交为不可变比较基线。验证可观察的业务和协议合同，不固定偶然调用或既存缺陷。对并发事件顺序进行有界穷举并检查明确不变量，使用受控调度与生成输入运行实际 TypeScript 路径。先证明故意破坏的真实代码变体会使检查失败，再恢复并重跑。在 PR 验证证据中记录覆盖文件、函数、边界和已验证提交。

离线端点 fixtures 和原生 SDK 测试不证明在线后端兼容。本地收据序号不是服务端事务版本。模型检查通过不证明未建模 JavaScript、操作系统浏览器行为或服务端实现。应与聚焦测试、类型检查及 Electron 证据一同报告这些限制。

## 考虑过的替代方案

- 将订阅、模型策略与运行时执行集中到一个 manager：会跨独立生命周期新增第二个所有者。保留已有所有者和窄合同。
- 为 status 监听和独立 SWR 请求继续添加 guards：仍保留重复终局和新鲜度 writer。显式表达操作终局和刷新收据。
- 依客户端额度快照暂缓排队草稿，并在账号刷新时唤醒：将提交调度耦合到缓存的业务建议，还重复解析了请求所有者负责的目标。改为走现有提交链路，执行拒绝交给会话；额度恢复后的定时重试不在本次范围内。
- 要求包含缺陷的逐轨迹等价：会保留已知竞态。改为保留业务和外部合同，单独列明并验证修正。

## 验证

- AC1 — 回调、取消、过期与关闭下的单一登录终态由 `src/main/services/cherryCloud/CherryCloudService.ts` 与 `src/main/services/cherryCloud/CherryCloudLoopbackCallback.ts` 实现，并由 `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts` 与 `src/main/services/cherryCloud/__tests__/CherryCloudLoopbackCallback.test.ts` 验证。
- AC2 — 跨窗口共享单次订阅/门户操作、首个发送方归属与过期账号拦截由 `src/main/services/cherryCloud/portalSignIn.ts` 与 `src/main/services/cherryCloud/CherryCloudService.ts` 实现，并由 `src/main/services/cherryCloud/__tests__/portalSignIn.test.ts` 与 `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts` 验证。
- AC3 — 串行刷新独立结算、带作用域新鲜度回执及渲染层投影由 `src/main/services/cherryCloud/CherryCloudService.ts` 与 `src/main/services/cherryCloud/contracts.ts` 实现，并由 `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`、`src/main/services/cherryCloud/__tests__/contracts.test.ts` 与 `src/renderer/hooks/__tests__/useCherryCloudReceipt.test.ts` 验证。
- AC4 — SSE 通知失败与取消保持可重试且不确认未处理变更由 `src/main/services/cherryCloud/CherryCloudNotificationService.ts` 实现，并由 `src/main/services/cherryCloud/__tests__/CherryCloudNotificationService.test.ts` 验证。
- AC5 — 通用选择器不依赖云端策略且推荐项仅作操作行不可选为模型由 `src/renderer/components/cherryCloud/CherryCloudModelSelector.tsx` 与 `src/renderer/components/cherryCloud/useCherryCloudModelSelectorData.ts` 实现，并由 `src/renderer/components/cherryCloud/__tests__/CherryCloudModelSelector.test.tsx`、`src/renderer/components/cherryCloud/__tests__/useCherryCloudModelSelectorData.test.ts` 与 `src/renderer/hooks/__tests__/useCherryCloudModelAvailability.test.ts` 验证。
- AC6 — 追问队列按捕获目标投递且不依赖客户端额度快照或额度恢复自动重发由 `src/renderer/components/composer/useFollowupQueue.ts` 与 `src/renderer/components/composer/QueuedFollowupsDock.tsx` 实现，并由 `src/renderer/components/composer/__tests__/useFollowupQueue.test.tsx`、`src/renderer/components/composer/__tests__/QueuedFollowupsDock.test.tsx` 与 `src/renderer/hooks/__tests__/useCherryCloudQuotaExhaustion.test.tsx` 验证。
- AC7 — 额度、限流、认证与权益失败在实时与冷重放路径中的准确区分由 `src/main/services/cherryCloud/__tests__/contracts.test.ts`、`src/main/services/cherryCloud/__tests__/autoModelPolicy.test.ts` 与 `packages/agent-runtime-claude-code/tests/invocations.test.ts` 验证。
- AC8 — PostHog 已从 `package.json`、`src/main/` 与 `src/renderer/` 移除（源码扫描为零引用）。
- AC9 — 保留的 PKCE/签名/HTTP 契约与安全边界由 `src/main/services/cherryCloud/__tests__/crypto.test.ts`、`src/main/services/cherryCloud/__tests__/cloudOrigin.test.ts`、`src/main/services/cherryCloud/__tests__/machineCode.test.ts`、`src/main/services/cherryCloud/__tests__/defaultModelAdoption.test.ts` 与 `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts` 验证。
- AC10 — 旧协调路径已清除，归属设计记录于 `src/main/services/cherryCloud/README.md`，并由 `src/main/services/cherryCloud/__tests__/` 与 `src/renderer/components/cherryCloud/__tests__/` 验证。

## 影响

- 当前没有在线后端环境。私有 ready 帧的假设必须明确；本地合同检查不能认证服务端部署行为。
- account、plans 和 models 是不同观察。读取失败保留过期事实，不伪造当前一致快照。
- 已被接收的提交可能因服务端拒绝额度而成为会话中的失败消息；它不会回到草稿队列，也不会在额度恢复时自动重试。
- 原生 archive 元数据必须先通过固定 SDK 的真实生产者与存储记录证明，再暴露可移植事实。
- UI 调用者范围较广，部分迁移不安全。此次修改内迁移各调用者并删除废弃路径；不扩大到无关行为和文件。
