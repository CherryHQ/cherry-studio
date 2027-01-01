# Agent Note: 原子写沿 symlink 写入其指向的目标文件

Status: implemented

[English](2026-12-19-atomic-write-follows-symlink-target.md) | 中文

## Problem

原子写的 buffer 路径（`atomicWriteFile`、`atomicWriteIfUnchanged`，以及二者背后的 `prepareAtomicWrite`）把临时文件放在传入路径旁边，再 rename 覆盖该路径。当这个路径是 symlink 时，rename 会用普通文件替换掉链接。链接原先指向的 dotfile 保留着旧内容，之后所有写到该路径的更新都落进一个私有文件，用户的 dotfile 管理工具（stow、chezmoi、yadm）不再跟踪它，且没有任何警告。`atomicWriteIfUnchanged` 的形态更糟：它的版本校验会穿过链接 stat，于是校验的是被链接的文件，替换的却是链接。`OpenClawService` 与 `deepSeekHarness` 写入的 `~/.openclaw`、`~/.dsh` 文件、Copilot token 文件，以及按路径写入的 `file.write_if_unchanged`，都会走到这个原语。`cliHost/configWriter`、`FileEditService` 和 memory MCP server 早已各自在写入前做了一次 `realpath`；缺的是共享原语这一层。

## Decision

`prepareAtomicWrite` 在打开任何文件之前先解析真正的写入目标。不是末级 symlink 的路径原样使用。末级 symlink 用 `realpath` 解析；临时文件放在被链接文件旁边、沿用该文件的 mode，并 rename 覆盖它，链接因此保留。dangling 链接则手工跟随到它指名的文件并创建该文件，与 `configWriter` 的结果一致。其他解析失败原样抛出（`ELOOP`、`EACCES`）：写入失败，链接保持不动。指向不存在目录的 dangling 链接像普通路径一样以 `ENOENT` 失败；创建目录仍由调用方负责。stream 变体（`createAtomicWriteStream`、`createPreparedAtomicWriteStream`，以及经由它们的 `copy` 与 `download`）仍会替换末级链接，留作 follow-up。

## Alternatives considered

目标是 symlink 时拒绝写入：这会把原本可用的 dotfile 配置变成硬失败，也与三处既有调用点相矛盾——它们都是写穿。只给暴露出来的调用方各自补 `realpath`：每个调用方多一份同样的前置代码，下一个调用方还会忘记。解析失败时退回调用方传入的路径：遇到 dangling 链接或循环链接时会静默替换链接，而这正是缺陷本身。

## Consequences

每次 buffer 原子写多一次 `lstat`；非链接目标的行为与之前完全一致。`atomicWriteIfUnchanged` 的版本校验 stat 的是 resolved 路径，校验的始终就是 rename 覆盖的那个文件。链接在写入临时文件之前解析，若其间链接被改指，写入会落到它原先的目标；版本校验覆盖的正是这个目标，所以写入只会落错位置，绝不会覆盖一个未经校验的文件。dangling 链的手工跟随在 40 跳后以 `ELOOP` 放弃，与内核一致，因此 `realpath` 之后被改成环的链不会空转。自引用链接现在以 `ELOOP` 失败，而不是被压成一个普通文件。managed-storage guard 不会解析 dangling 链接，因此经 dangling 链接指向 managed storage 内文件的 `file.write_if_unchanged` 会先把临时文件放到那里，随后版本校验拒绝写入、abort 将其清除；若在二者之间崩溃，会留下 `orphanSweep` 不收的 `.tmp-{uuid}`。与[保留 mode 的决策](2026-12-19-atomic-write-keeps-target-mode.md)一样，本次只覆盖 buffer 路径。

## Verification

- Regression — `src/main/utils/file/__tests__/fs.atomic-write-symlink.test.ts`：（真实文件系统，Windows 上跳过）穿过链接的写入保留链接并替换被链接的文件，临时文件放在被链接文件所在目录；`0600` 的被链接文件保持 `0600`；unchanged-version 写入提交到它校验过的文件上，对该文件的外部改写仍被拒绝，解析与校验之间链接被改指且原目标已被编辑时同样拒绝并保留该编辑；dangling 链接（绝对路径或相对链）会创建它指名的文件；指向不存在目录的 dangling 链接以 `ENOENT` 拒绝，自引用链接以内核的 `ELOOP` 拒绝，跟随途中被改成环的链以跳数上限的 `ELOOP` 拒绝，三者都保留链接；普通路径照旧被创建和替换。
- Regression — `src/main/utils/file/__tests__/fs.test.ts` 与 `fs.atomic-durability.test.ts` 保持全绿且未改动，在改动前后固定住无 symlink 时的行为。
