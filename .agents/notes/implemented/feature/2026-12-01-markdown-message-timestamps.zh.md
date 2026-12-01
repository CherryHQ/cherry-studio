# Agent Note: Markdown 文件中的消息时间

Status: implemented

[English](2026-12-01-markdown-message-timestamps.md) | 中文

## 问题

导出的对话会标明发送者，但用户无法从 Markdown 消息标题中得知发送时间。文件名上的时间记录的是导出时刻。[Issue #13272](https://github.com/CherryHQ/cherry-studio/issues/13272)

## 决定

对话和工作会话每次导出 Markdown 文件时，读取一次 `data.export.markdown.show_message_timestamp`。该设置默认为 `false`。启用后，消息标题会显示该消息已保存的 `createdAt`，按导出设备的本地时区格式化为 `YYYY-MM-DD HH:mm`。创建时间缺失或无法解析的消息保留原有标题。

## 备选方案

在通用 Markdown 序列化器中直接启用时间，会连带更改剪贴板、Word 文档及笔记集成的内容。由文件导出入口显式请求时间，使这些调用方可以沿用各自的输出格式。

## 影响

用户启用选项后，导出的文件才会采用新格式。同一段对话在不同时区的设备上导出，显示的本地时间可能不同。

## 验证

- AC1 — ExportService 渲染层测试覆盖不同消息的创建时间、默认标题和缺少创建时间的消息，分别运行包含及不包含推理内容的导出。
- AC2 — 在 Windows Electron 中对同一话题先开启、再关闭该选项后导出，所得文件依次使用带时间的标题和原有标题。
