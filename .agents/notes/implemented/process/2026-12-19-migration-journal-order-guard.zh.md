# Agent Note: 在 CI 里守卫迁移 journal 的时间戳顺序

Status: implemented

[English](2026-12-19-migration-journal-order-guard.md) | 中文

## Problem

Drizzle 判断一条迁移是否还要跑只看时间戳：`migrate()` 只在 journal 条目的 `when` 大于 `__drizzle_migrations` 里已记录的最大 `created_at` 时才应用，而 `created_at` 写入的就是 `when`（`drizzle-orm` `sqlite-core/dialect.js`、`migrator.js`）。于是时间戳不晚于前一条的条目，在已经应用过前一条的数据库上**永远不会跑**，而全新数据库会全部跑——静默的 schema 漂移，直到运行时 `no such table` 才暴露。`when` 来自 drizzle-kit generate 时的 `+new Date()`，所以机器时钟偏慢、跨机 cherry-pick 迁移、或冲突时保留旧文件而非重新生成，都能造出它。`drizzle-kit check`（会读 `_journal.json`，但只校验 snapshot 链）和 generate-and-diff 步骤都不比较时间戳，CI 因此全绿。

## Decision

`scripts/db/check-migration-journal.ts` 读取 `migrations/sqlite-drizzle/meta/_journal.json`，在 `idx` 不是 `0..n-1`、或任一条目的 `when` 不严格大于前一条时失败。带 `--future` 时，末条时间戳领先 `Date.now()` 超过 24 小时也失败。`pnpm db:migrations:check` 在 `drizzle-kit check` 之后带 `--future` 运行它；`pnpm db:migrations:generate` 经由 `scripts/db/generate-migrations.ts` 运行，该脚本把 generate 的参数转发给 drizzle-kit（pnpm 会把参数追加到脚本字符串末尾，用 `&&` 串起来会把参数塞给检查脚本），并在生成前后各跑一次 journal 检查。检查还会拒绝 `idx`/`when` 不是整数的条目；重新生成的指引要求连同 `_journal.json` 条目一起删除——drizzle-kit 按最后一条 journal 条目编号新迁移、不管文件是否已删，而 migrator 遇到条目对应的 `.sql` 缺失会直接失败。validation plan 的 `migrations` task 本来就执行 `db:migrations:check`，CI 无需改 workflow 即接上守卫。

## Alternatives considered

在 generate 时改写 journal 以强制时间戳单调，会掩盖时钟问题，且与 drizzle-kit 的产物不一致。比较 SQL 文件名里的时间戳与 `when` 抓的是 rename，而 rename 本来就会被 drizzle-kit 大声报错（`readMigrationFiles` 按 `tag` 定位文件）。在 generate hook 里检查未来戳被放弃：给条目盖上未来戳的那台机器，恰恰是时钟不可信的那台。改升级判定公式被否决：它与 drizzle 自己的规则等价，第二套规则只会分叉出假升级。

## Consequences

时间戳比较只在 journal 条目之间进行，因此是确定性的、不依赖 runner 时钟；`when` 是 epoch 毫秒，比较天然是 UTC，信息用 `toISOString()` 打印。未来戳检查是唯一依赖时钟的部分：它在 CI（runner 有 NTP 同步）运行、带 24 小时容差，漂移几小时触发不了它，失败也只会停下 `migrations` task，不影响任何测试。时钟偏慢的开发者现在会在 `pnpm db:migrations:generate` 时就看到失败和重新生成的指引，而不是发出一条被已升级数据库跳过的迁移。未来戳的条目会在合并前被拦下，因为合并后不改写已发布迁移就无法修复。

## Verification

- Regression — `scripts/__tests__/check-migration-journal.test.ts`：严格递增的 journal 通过；条目早于前一条、两条共享同一时间戳、`idx` 断档均失败；未来戳只在传入 `now` 且超出容差时失败。
- Regression — 真实 journal（`main@87ad7947`，64 条）上的 CLI：`pnpm db:migrations:check` exit 0；临时改成乱序的副本 exit 1 并点名两条条目；临时把末条改成未来戳，不带 `--future` exit 0，带 `--future` exit 1。
