# Agent Note: 原子写保留既有目标文件的权限位

Status: implemented

[English](2026-12-19-atomic-write-keeps-target-mode.md) | 中文

## Problem

每次原子写都以调用方给的 `mode`（未给时为 umask 默认值）打开临时文件，再由 rename 把这个 mode 带到目标上。保存用户自有外部文件的几条路径——agent 右栏文件编辑器（`FileEditService` 的 path 租约）、按路径写入的 `file.write_if_unchanged` 与 `writeIfUnchangedByPath`——从不传 mode，因为这个文件不由 App 来重新授权。经它们保存一个 `0600` 文件会被改写成 `0644`，放宽了文件所有者设定的权限。已在真实 UI 上复现：agent 工作区里一个 `0600` 文本文件，在右栏编辑并自动保存后变成 `0644`。

## Decision

在 `prepareAtomicWrite` 中，未给 `mode` 且目标已存在（POSIX）时，临时文件沿用目标当前的 mode，rename 因而保留它。显式 `mode` 仍然优先：写密钥的调用方继续收紧权限。新文件保持 umask 默认值。Windows 不变（其 mode 只承载只读位）。stream 变体（`createAtomicWriteStream`，用于备份、诊断与 entry 流）维持原契约，不在本次范围内。

## Alternatives considered

让每个调用方自行 stat 目标并传 mode：三处调用重复 stat，下一个调用方还会忘记。rename 后再 `fchmod`：文件会在一个窗口期内以更宽的权限落盘，且每次写多一次系统调用。只把现状写进文档：App 悄悄放宽用户文件权限这类回归，迟早会以安全报告的形式回来。

## Consequences

未给 mode 且覆盖既有文件的原子写多一次 `stat`。若目标恰在这次 stat 与 rename 之间被替换，会保留过期的 mode——与它周围的版本检查属于同一类竞态。JSDoc 契约改为：除非另有指定，保留目标原有的 mode。

## Verification

- Regression — `src/main/utils/file/__tests__/fs.test.ts`：对 `0600` 目标的 buffer 写与 unchanged-version 写都保持 `0600`；既有的默认 mode（新文件）与显式 mode（收紧）用例不变。
- Real-app replay — 已注册 agent 工作区中的 `0600` 文本文件，在右栏文件编辑器中打开、编辑并自动保存：修改前为 `0644`，修改后为 `0600`。
