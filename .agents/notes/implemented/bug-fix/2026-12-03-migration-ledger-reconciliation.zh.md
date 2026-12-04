# Agent Note: 迁移前核对分叉的迁移账本

Status: implemented

[English](2026-12-03-migration-ledger-reconciliation.md) | 中文

## Problem

drizzle 的 SQLite 迁移器只依据一个值决定要执行哪些迁移：`__drizzle_migrations` 中最新的 `created_at`。它从不把已记录的迁移链与随包发布的迁移链做比较。因此，由内部构建写入、且其后续迁移后来被压缩进一个发布迁移的数据库（`A B C` → `A M`），在下一次发布时必然出问题：`M` 重新执行 schema 中已存在的 DDL，整个迁移事务回滚；或者时间戳早于已记录末尾的改动迁移被静默跳过。无论哪种情况，`DbService` 都会在初始化时失败，用户看到的是启动失败对话框，而不是自己的数据。

## Decision

`applyMigrations` 在 `migrate()` 之前运行账本核对。核对读取 `__drizzle_migrations` 中完整的已应用序列，而不仅是末尾。任一方向的前缀关系都交给 drizzle 处理：落后于发布链的数据库正常向前迁移，领先于发布链的数据库已按无操作处理。

只有真正的分叉才做修复：把随包发布的迁移链重放到内存数据库，并把得到的 schema 与在线 schema 逐项比较——表、列的类型/可空性/默认值/主键、外键、CHECK 约束、索引、视图和触发器。仅当本构建期望的每个对象都已存在，且在线 schema 中没有额外的、`NOT NULL` 又无默认值的列（即本构建永远不会写入的列）时，才把 `__drizzle_migrations` 改写为发布链。改写是一个 immediate 事务，不触碰其他表；若随后的 `migrate()` 抛出，原始账本行会在错误继续传播前恢复。

其他任何差异都会在写入之前抛出 `MigrationChainMismatchError`，并报告第一处不同的迁移序号和具体不兼容点。数据库文件保持不变，备份或应用外修复路径仍可处理它。

## Alternatives considered

- 对任何分叉都直接失败、绝不修复。这会让 schema 其实已经正确的安装永久无法启动，即使数据并没有风险。
- 比较哈希后重放发布链。重放正是要修复的重复 DDL 失败本身。
- 维护所有内部发布链的登记表。每次压缩都要扩展，而且仍然覆盖不了一次性的内部构建。
- 只要账本分叉就修复。没有证明 schema 就改写账本，会让 drizzle 跳过其效果缺失的迁移。

## Consequences

由内部构建写入、但 schema 已包含发布链效果的数据库可以正常启动，聊天数据得以保留。真正分叉的数据库会以明确、非破坏性的错误失败，而不是抛出难以理解的 SQLite 约束错误。核对只在账本确实分叉时重放一次发布链到内存。它从不修改 schema 对象，因此唯一的持久变化是账本改写。如果新构建要求一个额外且必填的列，它会拒绝缺少该列的分叉，而不是启动后在写入时失败。

## Verification

- Regression — `migrationChain.test.ts`：压缩后的分叉被判为等价并改写账本且保留既有行；缺少发布链效果的分叉被拒绝且账本不变；缺少必填列的分叉被拒绝；前缀升级与领先于发布链的数据库交给 drizzle 处理。
- Regression — `applyMigrations.test.ts`：由未发布构建分叉的真实生产迁移链被改写且保持幂等；删除某个发布链表后再次运行会被拒绝，同时保留分叉的账本行。
- Regression — `applyMigrations.populated.test.ts`、`restorePromotion.test.ts`、`appliedChain.test.ts`、`LegacyBackupManager.test.ts`、`backupRestoreGate.test.ts` 与 `DbService.restoreApis.test.ts`：既有的迁移、恢复与备份行为不变。
