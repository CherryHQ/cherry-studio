# Agent Note: 二进制安装强制要求 registry 提供 sha256

Status: implemented

[English](2026-12-19-binary-install-requires-sha256.md) | 中文

## Problem

`installBinaryAgent` 只在 registry 条目带 `sha256` 时才把下载到的 agent 归档与它比对：缺失摘要就静默跳过校验，归档随后被解压、标记为可执行并发布为该 agent 的 launcher。registry schema 里 `sha256` 是可选的，归档 URL 也只要求是 `https://`，因此一个没有摘要的条目会把任意 HTTPS 主机上的任意内容当作已安装、可运行的 agent 接受下来。这个缺口是现实存在而非假设：撰写时线上 registry 的 149 个二进制平台条目中有 37 个缺摘要（`devin`、`cursor`、`junie`、`cortex-code`、`corust-agent` 的全部平台，`stakpak` 与 `vtcode` 的大部分平台）。下载周边的其余防御——大小上限、zip-slip 检查、拒绝 symlink、严格 tar、独占建文件——都是有意的，所以这个可选校验更像疏漏而非立场。

## Decision

`installBinaryAgent` 强制要求 `recipe.sha256`。缺摘要的条目在函数第一条语句即被拒绝——先于任何下载、目录创建与 `chmod`——错误为 `Agent registry entry has no SHA-256; refusing to install an unverified archive`，并经既有的安装失败 detail 呈现给用户。比对逻辑不变：摘要错误仍以 `Agent archive SHA-256 mismatch` 失败且不发布任何内容。`installRecipe.ts` 中的 schema 有意保持 `sha256` 可选（见 Alternatives considered）。

## Alternatives considered

在 zod schema 中强制 `sha256`：整份 registry JSON 是一次性解析的，一个缺摘要的条目会让所有依赖 registry 的查询失败——包括 npm、uv 安装与更新检查——而不只是它自己的安装。下载后再检查：对一个永远装不上的条目白白消耗带宽并把归档落到 staging；回归测试已把拒绝固定在 `fetch` 之前。只告警不拒绝：等于给现状多写几行代码。客户端维护归档主机白名单或 pin 摘要：registry 的归档分布在多个主机且随版本变化，两者都会在下一次 publisher 发版时失效。

## Consequences

缺 `sha256` 的 registry 条目在 publisher 补齐摘要前无法通过 Cherry 安装，内置的 `devin` 与 `cortex-code` preset 亦不例外；用户得到的是明确原因，而不是一个未经校验的二进制。更新与版本检查不经过 `installBinaryAgent`，照常报告可用版本，因此对这类条目发起的升级会在安装阶段以同一条消息失败。Follow-up：`getVersion` 不应对缺 `sha256` 的条目提供升级。摘要与归档 URL 同在一份未签名的 registry JSON 里，安装时经 TLS 拉取，所以信任根不变：仍是 ACP registry 运营方加 TLS。本修复关闭的是"缺失即跳过"；它不防御 registry 或 CDN 本身被替换，那需要 registry 侧签名。

## Verification

- Regression — `src/main/services/cliHost/__tests__/installBinary.test.ts` "refuses a registry entry without sha256 before downloading or writing anything"：无 `sha256` 的 recipe 以 registry 消息拒绝，且 `fetch`、`chmod`、agents 根目录与 launcher 目录均未被触碰。在修改前的代码上为红（调用以 launcher 路径 resolve）；把检查挪到下载之后会在 `fetch` 断言处失败。
- Regression — `src/main/services/cliHost/__tests__/installBinary.test.ts` 与 `uninstall.test.ts`：既有 fixture 现在携带各自所提供字节的真实摘要，因此正确摘要仍可安装与升级，错误摘要仍以 `SHA-256` 失败，zip-slip、tar symlink 与 `EEXIST` 用例仍抵达各自的断言。
