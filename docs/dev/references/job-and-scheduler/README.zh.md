---
description: 后台任务与调度器文档入口 — JobManager 与 SchedulerService 的文档地图与快速导航
sources:
  - src/main/core/job
  - src/main/core/scheduler
---

# 任务与调度器

[English](README.md) | 中文

Cherry Studio 统一后台任务与定时调度系统。

## 不变量

- `INV-JOB-01` — 启动恢复遵循每个任务持久化的恢复策略（`abandon`、`retry`、`singleton`），且绝不重置或取消当前进程中已在执行的任务，防止跨静默窗口重复派发。（执行保障：`src/main/core/job/__tests__/JobManager.integration.test.ts`、`src/main/core/job/runtime/__tests__/recovery.test.ts`）
- `INV-JOB-02` — 队列并发上限在串行写事务（`DbService.withWriteTx`）中仅统计 `running` 行；跨重启的资源串行化必须由处理器自有的第 3 层业务互斥锁保障，而不能仅依赖队列 `concurrency=1`。（执行保障：`src/main/core/job/__tests__/JobManager.integration.test.ts`、`src/main/core/job/__tests__/JobManager.pause.test.ts`）
- `INV-JOB-03` — `SchedulerService` 强制调度 ID 唯一（重复注册会替换先前条目），保持注销幂等，并在注销或服务停止时彻底释放其持有的定时器。（执行保障：`src/main/core/scheduler/__tests__/SchedulerService.test.ts`）

| 文档 | 覆盖内容 | 目标读者 |
|---|---|---|
| [overview.md](./overview.md) | 架构设计、双服务分离、数据库驱动派发 | 新贡献者 |
| [scheduler-usage.md](./scheduler-usage.md) | 选型决策树：SchedulerService vs `registerInterval` vs 原生 `setInterval` | 所有调用方 |
| [concurrency-and-locks.md](./concurrency-and-locks.md) | 四层锁模型与业务级资源锁 | 处理器作者 |
| [handler-authoring.md](./handler-authoring.md) | 如何编写 JobHandler（恢复 / 重试 / 补跑 / 进度） | 处理器作者 |
| [migration-checklist.md](./migration-checklist.md) | 现有服务迁移分步检查清单 | 服务迁移者 |
| [scheduled-tasks-page.md](./scheduled-tasks-page.md) | 定时任务页面用法、会话选择、分页与快捷键升级 | 功能贡献者 |
| [定时任务页面规范](../../../../.agents/notes/implemented/feature/2026-10-31-scheduled-tasks-page.md) | 提案：独立侧边栏页面、任务分组与关联会话 | 产品与实现贡献者 |

## 快速导航

- 需要将后台工作入队？ → 参见 [overview.md / "When to use JobManager"](./overview.md)
- 需要定时调度回调（cron / 间隔 / 一次性）？ → 参见 [scheduler-usage.md](./scheduler-usage.md)
- 正在从自定义队列迁移？ → 参见 [migration-checklist.md](./migration-checklist.md)
- 处理器遭遇并发库写入冲突？ → 参见 [concurrency-and-locks.md](./concurrency-and-locks.md)
- 启动恢复如何工作（60 秒静默窗口、运行中关闭）？ → 参见 [overview.md / Startup Recovery](./overview.md#startup-recovery)
- 处理器在何处注册，为何 fire-and-forget 的 `onAllReady` 不是注册边界？ → 参见 [handler-authoring.md / Registration timing](./handler-authoring.md#registration-timing)
