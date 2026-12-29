# Agent Note: 备份保留按文件名时间戳决定删除顺序

Status: implemented

[English](2026-12-19-backup-cleanup-orders-by-filename-timestamp.md) | 中文

## Problem

`cleanupOldBackups` 是本地、WebDAV、S3 三路备份共用的唯一保留清理入口：它列出备份，并删除超出 `maxBackups` 的全部文件。它直接复用了为 UI 构建、按 mtime 排序且无 tie-breaker 的列表，于是删除决策继承了 mtime 的全部弱点。一份备份的 mtime 若被外部复制、恢复或错误时钟改写，就可能被删掉而更旧的备份反而留下；mtime 落在未来，则最旧的备份永生。mtime 相同时退化为目录枚举顺序，哪份备份被删取决于文件系统。本地列表由 `fs.stat` 构建，而它会跟随 symlink：链接会借用目标的 mtime 并占用一个保留名额；坏链接（dangling symlink）则让整个列表以 `ENOENT` reject，清理因此静默地什么都没做。保留功能默认关闭（每一路的 `max_backups` 都是 `0`），只有设置过保留数量的用户受影响。已用真实文件系统 fixture 复现：每一种 mtime 失真场景下，被删的都是最新的备份。

## Decision

保留候选改按备份文件名中编码的时间戳（`cherry-studio.<YYYYMMDDHHmmss[SSS]>.<host>.<device>.zip`）排序，最新者在前。文件名是 App 自己写入的创建时间，没有外部工具会改写它。14 位秒级与 17 位毫秒级两种形式比较时，把秒级形式补齐到毫秒级再比。mtime（最新者在前）作为次键，文件名作为最终确定性的 tie-breaker。UI 列表的排序不变。`listLocalBackupFiles` 改用 `lstat`，symlink 不再算作备份条目；单个条目 `lstat` 失败时记录日志并跳过，而不是让整个列表失败。WebDAV 与 S3 走同一个函数，远端保留因此不再依赖服务器上报的修改时间。

## Alternatives considered

保留 mtime、只补 tie-breaker：只修了人为构造的同 mtime 场景，而真实场景里的问题是 mtime 本身就是错的。把时间戳解析成 `Date` 再比：等长的纯数字字符串直接按字符串比较就是正确的，补齐长度即可处理混合位数，不必引入日期与时区处理。复制时保留 mtime：App 管不到外部工具和远端服务器。对 symlink 先 `lstat` 再 `stat` 以继续列出它：多写代码只为把一个并非备份的条目留在保留集合里，而且偏向了会删掉真实备份的那一侧。

## Consequences

本地备份目录里的 symlink 不再出现在备份列表中，也永不参与保留清理。这是 UI 可见的行为变化：以前链接会出现在列表里，并按其目标的 mtime 排序。方向是保守的：链接永不被删，坏链接也不再遮蔽所有真实备份。无法 `lstat` 的条目（在 `readdir` 之后被移除、被锁定）会被跳过并记录 warning，因此在同步客户端改写目录期间列表可能短暂不完整。同一秒内的一份秒级与一份毫秒级备份按文件名比较视为相等，随后由 mtime 决定顺序。重命名备份文件仍会改变其保留排位，因为文件名现在是事实来源。UI 列表仍按 mtime 掾序，因此在 mtime 失真时，展示顺序可能与保留优先级不一致。

## Verification

- Regression — `src/main/services/__tests__/LegacyBackupManager.retention.test.ts`（真实文件系统 fixture）：文件名最新的备份即使 mtime 最旧，在 `maxBackups: 1` 下仍被保留；三份 mtime 相同的备份在两种枚举顺序下都保留文件名最新的两份；mtime 落在未来不再让最旧的备份永生；文件名与 mtime 一致的对照组仍先删最旧者。
- Regression — 同一文件：14 位秒级文件名按补齐后的时间戳在 17 位文件名之间排位；14 位文件名与同一秒的 17 位文件名依次回退到 mtime、再到文件名。
- Regression — 同一文件：symlink 条目既不被列出、也不计入保留、更不会被删，其目标文件保持原样；坏 symlink 不再让列表 reject；在 `readdir` 与 `lstat` 之间消失的条目被跳过，而不是让整个列表失败。
- Regression — 同一文件：服务器上报的修改时间不一致时，WebDAV 与 S3 保留仍留下文件名最新的备份。
