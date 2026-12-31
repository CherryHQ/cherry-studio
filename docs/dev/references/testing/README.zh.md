---
description: 前端、SQLite 与远端智能体协议测试参考文档
sources:
  - tests
  - src/renderer
  - packages/ui
---

# 测试参考

[English](README.md) | 中文

Cherry Studio 的测试规范与测试脚手架：明确什么测试值得编写，以及如何从渲染进程 UI 到 SQLite 数据层逐层验证应用行为。

## 所有权与防腐层（Ownership & ACL）

- **SQLite 测试脚手架（`tests/helpers/db`、`setupTestDatabase`、`replayMigration`、`insertAgentSessionMessages`）**：提供隔离的文件型 SQLite 数据库，经由 `MockMainDbServiceUtils.setDb()` 接入 `application.get('DbService').getDb()`，自动执行生产迁移、`PRAGMA foreign_keys = ON`、FTS5 触发器与按测试隔离的表截断。
- **统一 Mock 与 AI 线协议脚手架（`tests/__mocks__/`、`tests/main.setup.ts`、`tests/helpers/ai/`）**：拥有 `mockApplicationFactory()`、`@test-mocks/main/DbService`、`@test-helpers/mocks/nodeFsMock` 以及用于真实本地 HTTP 线协议测试的 `setupAiPipeline`，并在全局保持 `node:fs`/`node:os`/`node:path` 为真实模块。
- **前端与 E2E 测试规范（`docs/dev/references/testing/frontend-testing.md`）**：`src/renderer/`、`packages/ui/` 与 `tests/e2e/` 在分层选择、无障碍查询、Mock 边界与评审门控方面的唯一事实来源。
- **契约价值与故障证据策略（本 README）**：统一约束全部测试项目的反行为钉死规范与三项故障证据要求。

## 不变量

- `INV-TESTING-01` — 基于 SQLite 的主进程测试必须使用 `setupTestDatabase()`，配合生产迁移、`PRAGMA foreign_keys = ON`、FTS5 虚拟表以及按测试隔离的表截断机制，而非手写建表语句。（执行保障：`tests/helpers/db/__tests__/testDatabase.test.ts`）
- `INV-TESTING-02` — 含数据迁移测试在真实预置数据的数据库上重放生产迁移，验证表结构升级能够无损保留既有数据。（执行保障：`src/main/data/db/__tests__/applyMigrations.populated.test.ts`）
- `INV-TESTING-03` — AI 管道集成测试通过 `setupAiPipeline` 驱动真实本地 HTTP 线协议流量，并在测试间严格隔离夹具与已记录请求，而非仅对夹具 mock 做自证断言。（执行保障：`tests/helpers/ai/__tests__/setupAiPipeline.test.ts`）

| 文档 | 用途 |
| --- | --- |
| [前端测试指南](./frontend-testing.md) | 渲染进程、`packages/ui` 与 E2E 测试的规范性要求 — 分层选择、Mock 边界与评审门控 |
| [数据库测试指南](./database-testing.md) | 面向 SQLite 主进程代码的 `setupTestDatabase` 脚手架、迁移实践与反模式 |
| [远端智能体测试规范](../ai/remote-agent-testing.md) | 经由真实桌面端执行与持久化链路的本地 WebSocket 客户端验收测试 |

## 测试运行时

Vitest 运行在 `.node-version` 指定的系统 Node 上，但 [`tests/electronPool`](../../../../tests/electronPool/index.ts) 会让每个产品测试文件在使用 Electron 内置 Node 的 worker 中运行，与应用的 Node API、V8 和 `Intl` 保持一致。常用命令无需改动。

- `scripts`、`docs-content-mapper` 和 `remote-transport` 留在系统 Node 上，包级 `vitest.config.ts` 也是如此。
- worker 中的 `process.execPath` 是系统 Node，因此通过它启动的子进程不使用 Electron。
- 在 Linux 上，`sharp` 在 Electron 下会崩溃（[#20485](https://github.com/CherryHQ/cherry-studio/issues/20485)），因此 `tests/electronPool/linuxSharpTests.json` 中的文件使用系统 Node 运行；`pnpm test:main` 会包含它们。新增的图片解码测试若在 Linux 上因 `SIGSEGV` 失败，请加入该列表。

## 已废弃与反模式（Deprecated & Anti-patterns）

- **行为钉死测试与夹具自测**：拒绝冻结可变产品默认项、复制实现输出、锁死提示词或日志文案、检查私有结构，或未运行生产代码仅对本地 mock 自证的测试。
- **覆写 `@application` 注入 `DbService` 或手写 `CREATE TABLE` SQL**：绝不在测试内局部 mock `@application` 或手写建表语句；统一使用配合生产迁移的 `setupTestDatabase()`。
- **嵌套调用 `setupTestDatabase()`、在数据库脚手架内使用 `.concurrent` 或仅回退 `__drizzle_migrations`**：每个测试文件仅在外层调用一次 `setupTestDatabase()`，迁移测试使用 `beforeMigration` / `replayMigration`，涉及删表的测试放入独立文件。
- **重新添加全局 `vi.mock('node:fs', importOriginal)` 绕过代码**：`tests/main.setup.ts` 已保持 `node:fs` 真实可用；确需桩化文件系统调用时，仅局部使用 `vi.spyOn` 或 `@test-helpers/mocks/nodeFsMock` 中的 `createNodeFsMock`。

## 禁止编写行为钉死测试

在所有测试项目中，断言预期必须源自承诺的契约，而非当前实现碰巧产生的结果。保留一条测试前，必须同时回答两个问题：

1. 哪一个具体的生产缺陷会让这条测试失败？
2. 在保持契约不变的内部重构之后，这条测试是否仍能通过？

如果第一个问题答案不明确，或第二个问题答案为否，则应删除该测试或将其改写为针对真实契约的测试。不要仅为了维持测试数量或覆盖率而保留它。

可观测的产品表现并不自动构成值得冻结的契约。当前的默认提供商、侧边栏顺序、初始展开状态、分页大小、图标或控件摆放位置都属于可变产品选择。把这些选择抄进测试只会让下次有意改动被迫修改两处。测试标题或注释里写上“contract”并不能让它成为契约。

必须为每条预期指明独立理由：数据完整性不变量、公共调用方需求、外部协议、无障碍要求或具体回归场景。例如，应测试用户保存的选择在重启后依然存在、加载下一页不丢失条目，而不是冻结默认内置哪些选项或当前分页包含多少条记录。当一条用例把有效行为与产品快照混在一起时，应移除快照断言并保留行为验证，且不要在另一层改写为等价快照。

拒绝以下反模式：

- **测试夹具本身：**在测试中构造对象或 mock 函数，随后仅断言它自身的值或行为而未运行生产代码。在测试里重新实现一遍解析器或过滤器并不能测试真正的解析器或过滤器。
- **复制实现输出：**使用被测实现本身计算期望值，或仅因快照反映最新输出就批准它。
- **锁死文案：**断言精确的提示词句子、翻译词条标点或日志措辞。提示词里含有一句安全说明并不证明工具真的执行了权限控制；应直接测试提示词选择、插值、文件加载与实际权限裁决。
- **锁死内部结构：**断言单例的具体类、私有辅助函数调用、内部 Hook 注册次数、装饰性样式类或偶然的 DOM 嵌套层级。
- **复制配置常量：**把预设目录、默认设置、菜单顺序、分页常量、迁移序号或 Schema 版本号抄写成预期字面量。应改为测试调用方行为或独立定义的兼容性不变量。
- **宣称超出断言所证：**测试标题写着“清理临时目录”却只检查赋值了一个本地标记，或写着“转义 LIKE 通配符”却只检查返回值存在。应改为断言可观测的清理结果或匹配结果，否则删除虚假覆盖。
- **在运行时测试类型：**赋值一个带类型字面量并断言同一字面量。类型级断言仅用于有意义的公共类型契约；运行时 Schema 应使用可接受与应拒绝的输入加以测试。

评判标准是契约本身，而非匹配器形式。外部请求载荷、持久化数据库行、错误码、无障碍角色、协议标识符以及独立维护的注册表之间的关系都可以是正当的精确预期。Mock 调用可以证明某项外部副作用的发生或未发生；经过评审的小型快照可以刻画线协议契约。这些都不应机械删除。前端专项规则（含布局与快照例外）见[前端测试指南](./frontend-testing.md)。

## 新增或实质修改业务测试的故障证据

无法因标题所宣称的原因而失败的测试属于虚假覆盖。对于每条新增或实质修改的业务逻辑测试，变更必须给出以下全部三项证据：

1. 独立契约来源：数据完整性不变量、公共调用方需求、外部协议、无障碍要求或具体观察到的回归缺陷。实现当前输出本身不是契约来源。
2. 合理故障实现：未来改动可能犯下的具体现实错误（例如“分页忽略 `offset`”或“seeder 覆盖了用户自定义行”）。
3. 区分故障的断言：按“正确实现通过 → 故意注入故障在目标断言失败 → 恢复实现通过”完成验证。编译失败或导入失败不计为故障触发测试失败，且临时故障绝不可提交。

将上述证据记录在 Pull Request 中（每个场景简短列出即可），不要在每条测试里堆砌模板注释。删减已有测试中的断言时，需重新确认剩余用例仍能证明其标题宣称的契约，并如实报告实际运行的测试、Lint 或文档检查范围。

持久化、权限与竞态场景属于高风险领域，其故障证据需要独立复核。第二位审阅者或智能体若未重跑故障或核查区分性断言、仅回复“看起来已覆盖”，不构成充分证据。

决策记录：[业务测试故障证据](../../../../.agents/notes/archived/testing/2026-11-29-business-test-fault-evidence.md)。

## 可选滚动同步变异测试试点

安装仓库锁定依赖后，在仓库根目录运行：

```sh
npm exec --yes --package=@stryker-mutator/core@10.1.1 --package=@stryker-mutator/vitest-runner@10.1.1 -- stryker run stryker.conf.mjs --reporters clear-text,json
```

该命令直接提供两个固定版本的 Stryker 包，无需修改依赖清单或锁文件。命令与运行器兼容性已在真实生产代码、选定测试及试点配置文件的临时副本上验证，不代表完整应用工作区的验证结果。JSON 报告写入 `reports/mutation/mutation.json`；应逐项检查存活（survived）或未覆盖（uncovered）的变异体，而非将汇总得分当作结论。

本次有界试点共生成 42 个变异体：29 个被击杀、0 个存活、13 个未覆盖、0 个错误。未覆盖变异体均位于 `createInputScrollHandler` 中，选定测试套件未调用该函数。即使 Stryker 的 `coverageAnalysis` 设为 `off`，Vitest 运行器仍会收集单测试覆盖率，因此该设置已移除。未覆盖变异体不会在套件中执行。这些结果证明已覆盖变异体 100% 被击杀，而非证明 `scrollSync.ts` 已被完整覆盖。该试点保持按需可选，不设 CI 任务或全仓得分目标。
