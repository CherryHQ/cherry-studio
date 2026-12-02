# Cherry Studio 无法启动时的修复指南

Cherry Studio Doctor 用于修复无法启动的 Cherry Studio。运行需要联网、约 100 MB 可用空间，以及应用内已配置好的模型服务商。

## 运行

macOS 或 Linux：

```sh
curl -fsSL https://cdn.cherry-ai.com/doctor/doctor.sh | sh
```

Windows（PowerShell）：

```powershell
irm https://cdn.cherry-ai.com/doctor/doctor.ps1 | iex
```

Windows 也可以下载 `doctor.cmd` 后双击运行，它会自动下载并执行 PowerShell 入口。

## 执行过程

1. 工具会定位你的 Cherry Studio 数据，检查数据库、日志与还原状态。这一步不会修改任何内容。
2. 列出应用内已保存的服务商与模型，并推荐一个用于修复的模型。你可以直接使用，也可以自行选择。使用模型可能产生服务商费用。
3. 用一个极小的请求验证模型。失败时会尝试下一个候选；全部失败则不修改任何数据并退出。
4. 创建备份并校验归档，然后展示修复可能改动的内容。
5. 要求你键入确认。随后修复智能体以最大权限运行，可以在你的电脑上执行命令。**风险由你自担。**
6. 智能体结束后，工具会启动 Cherry Studio 并确认它能保持运行。如果仍无法启动，工具会还原备份并重新启动应用。
7. 修复成功后可以删除临时文件。备份默认保留，除非你明确选择删除。

## 出问题时

- 备份归档保留在报告所示的会话目录中。如需支持，请同时保留报告。
- 如果工具提示备份被还原到隔离目录，说明预检后活动数据已发生变化。请对比两者后选择需要的一份。
- 使用相同的 `--work-dir` 重新运行，可以对未完成的修复执行回滚。

## 限制

- 仅验证使用 API Key 的 OpenAI 兼容服务商。本版本不支持 OAuth、IAM、仅 Anthropic、仅 Gemini 以及 Cherry 托管服务商。
- 修复效果取决于模型判断与备份范围。Cherry Studio 数据目录之外新建的文件不会被还原。
- Linux 支持面向 glibc 发行版。
