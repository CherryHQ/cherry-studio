# Agent Note: 保持 CLI dotenv 渲染兼容两种解析器

Status: implemented

[English](2026-12-25-cli-config-dotenv-dual-parser-compatibility.md) | 中文

## 问题

CLI 凭据文件会被不同加载器读取：Cherry 使用 npm `dotenv` 校验，Vibe 和 Hermes 使用 `python-dotenv` 1.2.2/1.2.4 读取同一文件。两种解析器在反引号定界符、反斜杠转义和 POSIX `${VAR}` 插值上行为不一致，因此 npm `dotenv` 能原样读回的表示，仍可能让 CLI 收到不同的凭据。

## 决策

`renderDotenvFile` 只选择两种解析器都能解码回原值的表示：两种解析器都按字面量读取时优先单引号；不存在共同反斜杠转义冲突时使用双引号；只有两种解析器都按字面量读取时才允许裸值。无法让两种解析器得到同一值的表示（包括 POSIX `${VAR}` 插值引用）会以本地化的 `CliConfigError` 显式抛错并拒绝写入，而不是写入损坏的值。未变更条目保持原样；分块逻辑与 npm `dotenv` 一样归一化 CRLF 和孤立 CR，因此已有的插值设置会被保留，不会当作新写入的值处理。

## 备选方案

仅用 npm `dotenv` 校验被否决，因为它会接受 `python-dotenv` 偷偷改变的表示。在双引号内转义引号和反斜杠被否决，因为 npm `dotenv` 不会还原这些转义。用自定义引号方案保留插值表达式也被否决，因为 `python-dotenv` 在去引号后无论引号风格都会展开它。

## 后果

对于无法通过两种解析器往返的新写入值，`renderDotenvFile` 现在会同步抛错；调用方必须暴露错误，而不是尽力写入文件。回归测试在真实 npm `dotenv` 旁保留 `python-dotenv` 解析器 oracle，避免后续引号调整悄悄破坏任一 CLI。

## 验证

- 回归 — `dotenv.test.ts` 验证通过 npm `dotenv` 和 `python-dotenv` 1.2.2/1.2.4 oracle 的往返（包括仅 python-dotenv 会剥离的空白字符）、以本地化 `CliConfigError` 拒绝不可表示值、未变更插值条目的保留以及孤立 CR 输入处理。
