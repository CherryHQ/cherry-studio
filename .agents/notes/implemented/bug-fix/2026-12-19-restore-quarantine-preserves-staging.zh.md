# Agent Note: Restore quarantine 保留 staging 树

Status: implemented

[English](2026-12-19-restore-quarantine-preserves-staging.md) | 中文

## Problem

当 restore journal 损坏（`restore-journal.json` 不可读、无法解析或未通过 schema 校验）时，preboot gate 的 `quarantineCorruptJournal` 无法信任任何 restoreId，于是把 journal rename 到一旁，再用 `rmSync` 删除整个 `restore-staging/` 根目录。生产环境中 undo aside 就放在这棵树里（`restore-staging/<restoreId>/aside/`），所以一旦 journal 损坏时恰好有崩溃把 live 数据库挪到 aside 而尚未替换，这次删除就销毁了用户数据的唯一副本——并且没有任何环节拒绝启动：`isLiveDbStranded` 对损坏 journal 返回 false，App 以空数据库启动。这属于 hardening 而非崩溃可达的缺陷：journal 是原子写（临时文件、fsync、rename、父目录 fsync），崩溃只会留下合法 journal，损坏需要一个独立的二次故障，例如非 ENOENT 的读错误或外部破坏。本修复覆盖的正是该故障落在已经 stranded 的 profile 上的情形。

## Decision

`quarantineCorruptJournal` 仍然清空 canonical 的 staging 根目录，但方式改为 rename 到同级的 `restore-staging.corrupt-<epoch>` 而不是删除，并在日志中记录 quarantine 路径。该 rename 走 `renameDurable`，因此树内的瞬态 Windows 句柄锁会先被重试，重试耗尽仍失败时根目录原地保留、只记日志，因为这棵树可能持有 live 数据库的唯一副本，任何失败路径都不得删除它。保留 canonical 根目录是安全的：journal 已被 rename 走，`hasPendingRestore` 为 false，`cleanupTerminalRestoreArtifacts` 直接返回；下一次用户发起的 restore 会在 staging 前先移除该根目录。staging 根目录不存在时保持 no-op。journal 的 quarantine 逻辑不变，并与 staging 共用同一个 `<epoch>`。现有清理逻辑都不会把这些 quarantine 目录当作活动 staging，也不会删除它们：`cleanupTerminalRestoreArtifacts` 只删除 canonical 根下的 `restore-staging/<restoreId>`，stale-artifact sweep 只枚举 backup temp 目录，failed-restore sweep 只匹配 `work-failed-<uuid>.sqlite` 文件，备份只拷贝 `Data/` 而不涉及 user data 根目录。它们被保留以供手工恢复，直到 full data reset 将其清除。

## Alternatives considered

把这棵树当作活动 staging 回滚：没有 journal 就没有可信的 restoreId 或 step，无法安全决定该撤销哪些 rename。让 `isLiveDbStranded` 通过探测每个 `restore-staging*/<id>/aside` 来发现 aside：能拒绝启动，但对 quarantine 目录做文件系统探测属于超出本次修复范围的行为变更。按时间或体积预算 GC 旧的 `restore-staging.corrupt-*` 目录：目前没有这套策略的归属，而自动删除唯一可恢复的副本正是本次变更要防止的结果。quarantine rename 失败时回退到 `rmSync`，与相邻的 journal quarantine 保持一致：该模式适用于仅供 forensics 的 JSON 文件，但用在可能持有 live 数据库唯一副本的树上，恰恰在 `renameDurable` 所针对的 Windows 扫描器锁场景下销毁数据，因此改为原地保留根目录。

## Consequences

每次 journal 损坏事件都会在 user data 根目录留下一个数据库大小的目录，并在 error 日志中写明路径；若重试后 rename 仍失败，则改为保留 canonical 的 `restore-staging/` 根目录，同样记录日志。数据从"被销毁"变为"可手工恢复"，但启动流程仍会以空数据库继续。full data reset 会清除这些 quarantine 目录：`shouldWipe` 只接受锚定的 `restore-staging.corrupt-<数字>` 形态，用户自命名的相似名称不受影响。quarantine 的 staging 根目录与 journal 的 GC 仍是 BackupService 的后续事项。

## Verification

- Regression — `src/main/data/db/restore/__tests__/restorePromotion.test.ts`：journal 损坏、live 数据库缺失、aside 停放在 staging 树内时，gate 正常 resolve，旧库与 work 库在 `restore-staging.corrupt-<epoch>/<restoreId>/` 下仍可读取，canonical 根目录消失，日志包含 quarantine 路径，且后续一次 gate pass 不会触碰 quarantine 目录。在原先的 `rmSync` 下该用例以 `expected exactly one quarantined staging root, got 0` 失败。
- Regression — `src/main/data/db/restore/__tests__/restorePromotion.test.ts`：对 quarantine rename 注入 `EPERM` 时根目录与 aside 原地保留并记录日志；journal 损坏但 staging 根目录不存在时为 no-op，且日志不会声称隔离了 staging。原先的 `rmSync` 回退以 `Cannot open database because the directory does not exist` 失败——aside 已被删除。
- Regression — `src/main/services/__tests__/dataReset.test.ts` 与 `src/main/services/__tests__/dataReset.paths.test.ts`：full reset 会清除 `restore-staging.corrupt-<timestamp>` 并保留用户自命名的 `restore-staging.corrupt-mine`；在 `shouldWipe` 接受该形态之前，quarantine 目录在 reset 后存活（`expected false to be true`）。
