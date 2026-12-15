# Agent Note: 迁移前核对分叉的迁移账本

Status: implemented

[English](2026-12-03-migration-ledger-reconciliation.md) | 中文

## Problem

drizzle 的 SQLite 迁移器只依据一个值决定要执行哪些迁移：`__drizzle_migrations` 中最新的 `created_at`。它从不把已记录的迁移链与随包发布的迁移链做比较。因此，由内部构建写入、且其后续迁移后来被压缩进一个发布迁移的数据库（`A B C` → `A M`），在下一次发布时必然出问题：`M` 重新执行 schema 中已存在的 DDL，整个迁移事务回滚；或者时间戳早于已记录末尾的改动迁移被静默跳过。无论哪种情况，`DbService` 都会在初始化时失败，用户看到的是启动失败对话框，而不是自己的数据。

## Decision

`runMigrations` 在调用 `migrate()` 前检查 `__drizzle_migrations` 中完整的已应用序列。两个方向的前缀关系都由 Drizzle 处理。落后于发布链的数据库正常向前迁移，领先于发布链的数据库保留当前迁移链。

遇到分叉时，迁移器将当前数据库结构与在内存中重放发布链得到的结构比较。比较会保留复合外键的分组，以及索引的排序规则和顺序。额外的唯一索引、启动后仍会保留的触发器，以及无默认值的必填列都可能改变写入行为，因此会导致迁移器拒绝该分叉。发布链中没有匹配账本记录的迁移必须仅包含可通过重放验证的新增结构变更。这可以防止尚未执行的数据修复被标记为已完成。

不兼容或无法验证的分叉会在写入前抛出 `MigrationChainMismatchError`。通过验证的分叉会跳过 Drizzle，并在外键检查和自定义 SQL 重放成功后，通过一个 immediate 事务仅替换账本。任何一步失败都会保留原账本。

## Alternatives considered

- 对任何分叉都直接失败、绝不修复。这会让 schema 其实已经正确的安装永久无法启动，即使数据并没有风险。
- 比较哈希后重放发布链。重放正是要修复的重复 DDL 失败本身。
- 维护所有内部发布链的登记表。每次压缩都要扩展，而且仍然覆盖不了一次性的内部构建。
- 只要账本分叉就修复。没有证明 schema 就改写账本，会让 drizzle 跳过其效果缺失的迁移。

## Consequences

仅涉及可验证结构变更的分叉数据库可以正常启动，并保留聊天数据。存在无法验证的数据迁移或不兼容的写入约束时，迁移器会停止并报告具体差异。只有分叉的账本才会触发内存重放。

## Verification

- `migrationChain.test.ts` 覆盖压缩后的分叉与前缀兼容性。拆开的复合外键和不同的索引排序规则会导致迁移被拒绝。后续外键检查失败也会保留原账本。
- `applyMigrations.test.ts` 覆盖生产迁移链分叉后缺少 `0043` 数据修复、存在额外唯一索引或触发器，以及缺表的情况。这些情况会保留原账本。兼容的生产迁移链分叉仍可修复。
- Regression — `applyMigrations.populated.test.ts`、`restorePromotion.test.ts`、`appliedChain.test.ts`、`LegacyBackupManager.test.ts`、`backupRestoreGate.test.ts` 与 `DbService.restoreApis.test.ts`：既有的迁移、恢复与备份行为不变。
