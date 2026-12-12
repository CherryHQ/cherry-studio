# Agent Note: GitHub 源安装包归档

Status: implemented

[English](2026-12-13-github-source-package-archives.md) | 中文

## Problem

在 [#27281](https://github.com/CherryHQ/cherry-studio/pull/27281) 之前，安装器将 `/zipball/<ref>` 和 `/tarball/<ref>` 链接视为仓库根链接，并改写为默认分支的 zipball 链接，因此 `/zipball/<tag>` 链接可能在没有提示的情况下安装默认分支。#27281 改为遇到无法识别的子路径时让安装失败，报告中的 `/zipball/main` 链接随即进入通用 Git 流程，并报错 `fatal: repository ... not found`。唯一绕开该流程的归档链接，是命中原有直接下载 ZIP 判据的 URL——即 URL 以 `.zip` 结尾、其后可带查询串或片段——例如 `/zipball/release.zip`；它们被原样交给下载器，并由文件名充当备用安装包名称（`release.zip` → `release`）。

## Decision

将 `zipball` 和 `tarball` 识别为携带 ref 的 GitHub 归档操作。保留操作名之后的原始路径后缀，包括斜杠、`refs/tags/...` 等前缀、百分号转义以及以 `.zip` 结尾的 ref。安装器处理 ZIP 归档，因此 tarball 链接通过 GitHub 的 zipball 路由下载同一个 ref。

ref 为空时，URL 解析即失败。对这两种归档操作，下载开始前或下载期间的任何失败都会终止流程，并报告粘贴的链接和失败原因。ZIP 校验失败也会报告这两项信息。仓库根链接、`/tree`、`/blob`、直接下载的 `.zip` 链接、`/archive/refs/...` 和无法识别的子路径沿用各自原有的处理流程。

当安装包的标识取决于备用名称时，这两种归档操作都使用仓库名。通过仓库根链接或任一归档链接安装同一个技能集合时，软件包 ID 保持一致。

## Alternatives considered

- 原生解压 TAR 会增加第二套解压流程，面临同样的安全问题，对安装指定 ref 没有额外收益。
- 改写到不含 ref 的 `api.github.com/.../zipball` 端点会丢失 ref，重现 #27281 所揭示的版本安装错误。
- 恢复 #27281 之前的回退行为会在没有提示的情况下安装默认分支。

## Consequences

GitHub 归档链接现在会安装指定的 ref。对于不存在的 ref，安装器可以报告 HTTP 404，以前则有可能在没有提示的情况下安装 `HEAD`。

## Verification

[sourceFetcher.test.ts](../../../../src/main/features/plugins/__tests__/sourceFetcher.test.ts) 中的以下用例通过：

- Regression — `installs zipball $ref without sending it to git or substituting HEAD` 覆盖 `main` 和 `refs/tags/v1.0.0`，并检查传给下载器的字节数和重定向次数上限。
- Regression — `downloads ZIP bytes for tarball %s without truncating or re-encoding the ref` 覆盖斜杠、百分号转义和以 `.zip` 结尾的 ref。
- Regression — `keeps collection package IDs stable across GitHub repository and archive URLs` 检查仓库根链接、zipball 和 tarball 得出的集合 ID 一致，以及使用 `/zipball/main` 的两个仓库各自获得不同的 ID。
- Regression — `reports a missing ref for /%s before HTTP or git access` 检查两种归档操作在访问网络或调用 Git 前就拒绝空 ref，并报告粘贴的链接和失败原因。
- Regression — `reports a 404 for an unavailable ref with the pasted tarball URL and skips git` 检查 HTTP 404 错误保留粘贴的 tarball 链接和下载错误。
- Regression — `rejects $regression with the pasted archive URL and validation reason` 覆盖 ZIP 路径冲突和文件数上限。
- Regression — `sends /issues to bounded git with the original URL instead of installing the available default branch` 检查无法识别的 GitHub 子路径仍交由 Git 处理。
- Regression — `preserves GitHub repository root, tree, and blob URL resolution` 和 `downloads a GitHub tree URL whose branch name contains a slash` 继续通过。
- Regression — `downloads GitHub release and archive zip URLs directly instead of the repo default branch zipball` 在发布附件和 `/archive/refs/...` ZIP 链接场景下继续通过。
