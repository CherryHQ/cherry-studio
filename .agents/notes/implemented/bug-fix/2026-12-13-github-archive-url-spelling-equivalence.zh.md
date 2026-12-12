# Agent Note: 等价的 GitHub ZIP 归档 URL

Status: implemented

[English](2026-12-13-github-archive-url-spelling-equivalence.md) | 中文

## Problem

GitHub 对 `main.zip`、`main%2Ezip` 和 `main.zip/` 返回同一份归档。插件预览原先会对整个 URL 字符串匹配 ZIP 后缀，因此后两种写法进入了 Git 流程。

同一项检查还可能将 `/download?file=main.zip` 等 GitHub URL 交给 ZIP 下载器，尽管其路径以 `download` 结尾。

## Decision

优先解析 GitHub 仓库链接。对其余主机名为 `github.com` 的 HTTP 和 HTTPS URL，检查路径的最后一段。从最后一个字面点号或百分号编码的点号处分隔，只解码一次扩展名。扩展名忽略大小写后等于 `zip` 时，走直接下载流程。

将去除首尾空白的输入交给下载器，并将其作为 `sourceUrl` 返回。保留文件名中扩展名前的原始部分作为备用名称，使等价的扩展名写法得到相同的备用名称。

## Alternatives considered

- 在原始字符串的后缀检查中加入转义和末尾斜线规则，查询或片段仍可能决定是否走 ZIP 下载流程。
- 先解码整个路径再提取文件名，可能把编码后的斜线变成路径分隔符，进而改变备用名称。

## Consequences

仓库链接和简写仍按原有规则选择归档和子路径。文件名以 ZIP 扩展名结尾的 blob 链接会在对应引用的归档中选取该文件所在的目录。

其他主机仍使用原始字符串的后缀检查和原有的备用名称规则。直接下载沿用现有的重定向与字节上限、取消机制、解压、安全清理及包大小检查。

## Verification

- Regression — `pnpm test:main src/main/features/plugins/__tests__/sourceFetcher.test.ts`: 检查报告中的写法是否误入 Git 流程、等价写法的备用名称是否不同、仅查询部分包含 ZIP 后缀时是否误触发下载，以及 ZIP 文件的 blob 链接是否失去仓库解析优先级。
