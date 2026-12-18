# Agent Note: 修复 DeepSeek Harness 凭据以适配 DSH 0.1.1

Status: implemented

[English](2026-12-16-dsh-credentials-healing.md) | 中文

## Problem

DSH 0.1.1 的凭据解析器（`@deepseek-ai/dsh-credentials-local`）在 `~/.dsh/.credentials.yaml` 中只接受 `version` / `refs` / `records` 作为顶层键，其他键一律以 `unknown top-level key` 报错。旧版 Cherry 曾把托管的 `CHERRY_STUDIO_CODEMATE_*_API_KEY` 写在顶层，因此 DSH 把文件迁移为 `version: 1` + `refs:` 之后每次启动都会崩溃（CherryHQ/cherry-studio#19267）。网关模式启动完全不碰该文件，旧污染会永远残留。

## Decision

`renderCredentials` 在写入前修复 `version: 1` 文档：标量 `refs` 会被重置为映射，但序列或其他集合永不丢弃；删除所有残留的托管顶层键（除非别名仍引用该条目、其键或其值中嵌套内容上的锚点），并把其他合法的非空顶层字符串收入 `refs:`。冲突时可用的嵌套字符串保留（与 DSH 自身的 flat 迁移一致），嵌套为空或 null 时改由已保存的顶层值接替——除非嵌套条目自身锚定了被他处引用的别名（如 grant 记录 payload 中的 token），因为 YAML `setIn` 会就地修改已锚定标量，替换它会改写所有别名——非字符串嵌套则两个条目都保留；仍被别名引用的锚定顶层条目同样原地保留，避免序列化断裂。直接写入若会覆盖被锚定且被引用的 `refs` 条目，会以点名文件的方式拒绝，而不是改写引用它的别名。只有缺失文件才会启用 versioned 布局；已存在但被清空或仅含注释的文件保持 flat，以兼容 DSH 0.1.0。新增 `healDeepSeekHarnessCredentials` 在不写入密钥的情况下执行同样的修复；网关选择先修复再记录预设，远程 cherry 覆盖启动同样会修复。修复只持有凭据锁，因此无关的配置锁不会阻塞网关启动；该锁本身会像 DSH 自己的凭据写入方一样等待 30 秒，因为正在运行的 DSH 记录变更可能跨越一次提供商往返持有它，而其他配置锁仍保持 2 秒等待。缺失、flat（pre-0.1.1）以及已健康的文件（含仅 records 的存储）一律不动，网关用户缺失文件时也不会新建。

## Alternatives considered

- 只修复托管键会让用户自己的残留顶层字符串继续以同样的错误导致 DSH 0.1.1 崩溃，因此所有合法字符串条目都会被收入 `refs:`。
- 始终写 versioned 布局会破坏仍在使用 DSH 0.1.0 的用户，因此 flat 文档保持不动，由 DSH 自行迁移。
- 经子进程环境传递密钥会暴露给 DSH 终端工具运行的每条 shell 命令；现有的环境变量剥离保持不变。
- 非字符串、空值或命名不合法的顶层条目同样无法放入 `refs:`，将其保留并由 DSH 报错，而不是静默销毁用户数据。

## Consequences

直接模式与网关模式启动最终都落在 DSH 0.1.1 可接受的文件上。旧版残留的托管密钥从顶层移除；用户密钥通过移入 `refs:` 得以保留，冲突时保留可用的嵌套值，嵌套为空或 null 时由已保存的顶层值接替——但嵌套条目锚定了被他处引用的别名时例外。非字符串嵌套、序列 `refs`、锚定了被引用别名的嵌套条目以及仍被他处引用的锚定条目等无法安全修复的布局保留并由 DSH 报错，网关选择失败时原生预设保持不动。损坏或被手动改坏的文件仍会快速失败，且错误中带有文件名。

## Verification

- Regression — `pnpm exec vitest run src/main/services/deepSeekHarness`（rebased 修订共 101 项测试）：空文件保持 flat、标量 `refs` 被修复而序列 `refs` 被保留、冲突时可用的嵌套值优先于残留顶层副本、嵌套为空或 null 时由已保存的顶层值接替——但嵌套条目锚定了被引用的别名时两个条目与所有别名都保留（被锚定的 `refs` 键仍可接替，指向锚定空值的嵌套别名被替换时不修改其目标）、非字符串嵌套与别名锚点（包括被锚定的键与嵌套在托管条目值内的锚点）被保留、直接写入拒绝覆盖被锚定且被引用的 `refs` 条目、仅 records 的存储保持不动、修复幂等、不受无关配置锁影响、且在凭据锁被正在运行的 DSH 写入方持有超过通用 2 秒超时时仍会等待、网关选择在不写密钥的情况下完成修复且失败时不落盘预设、cherry 覆盖启动同样会修复。
- Fault evidence — 七处故意引入的错误均在对应断言处使新测试失败，恢复实现后 101 项全部通过：把任意嵌套存在都当作可用值会删掉 null/空/非字符串嵌套背后的唯一已保存凭据；忽略被引用的锚点会在序列化时抛 `Unresolved alias`；仅检查顶层值自身的锚点会在键被锚定及锚点嵌套于托管条目值内时抛 `Unresolved alias`；在全部配置锁下修复会在外部持有的 `profiles/headless/package.json.lock` 上等满 2 秒后超时；让被锚定的 null/空嵌套条目接替会把 grant 记录中被别名引用的 token 改写为已保存的顶层值；直接写入凭据会以同样方式覆盖被锚定且被引用的 `refs` 条目；凭据锁仅等待 2 秒会在实时写入方持有超过 2.1 秒时拒绝修复。
- Regression — 相关文件通过 `oxlint` 与 `oxfmt --check`。
