# Agent Note: 保留 Computer Use 操作意图并绑定目标窗口

Status: proposed

[English](2026-12-15-computer-use-window-tasks.md) | 中文

## 问题

即使用户指定用 Computer Use 处理大型邮箱，模型也可能只查看一次界面就转用 Shell 脚本。前台窗口变化还可能让后续操作落到其他窗口。逐页输出全部辅助功能节点，既不利于批量检查，也难以让模型只看到已核验的结果。

## 提案

在追问和上下文压缩后保留用户为当前任务指定的操作方式。在已启用的 Automation REPL 描述中说明失败恢复流程，在技能中介绍如何在资源限制内采集数据。技能出现在目录中或智能体自行阅读技能，均不代表用户指定了操作方式。切换指定方式前先询问用户。独立获权的工具仍然可用。

基于 [SDK 提案](https://github.com/CherryHQ/cherry-computer-use/pull/42) 扩展现有 QuickJS 宿主。根据客户端和运行时探测能力。将窗口绑定到已授权的应用会话，操作前重新定位控件，保留观察不完整的证据。允许程序用 `emit: false` 隐藏观察正文。保留操作回执、错误和停止决定。在访问缓存数据或派发输入前复查[应用授权](2026-11-13-computer-use-app-approval.md)。不同所有者之间有冲突的桌面操作串行执行，等待授权时释放队列。

## 考虑过的替代方案

模式选择器增加了偏好设置，也无法表达仅对单次任务有效的指令。Shell 过滤器难以可靠判断命令意图。把原生客户端交给客体程序会绕过宿主检查。

## 验收标准

- AC1 — 启用后，话题和智能体工具说明跨轮次的操作方式选择和失败恢复。关闭时省略 Computer Use 指引。Bash 仍可独立使用。(verification: unit and request replay)
- AC2 — 兼容的 SDK 提供窗口清单、窗口内查询、控件定位、AX 变化和核验。目标失效时拒绝操作。旧客户端保留原有应用接口。(verification: integration)
- AC3 — 选择性输出保留分页提示、错误和回执。回放中对重叠邮件页去重，并如实报告覆盖范围不完整的情况。(verification: unit and QuickJS replay)
- AC4 — 撤权、取消和停止阻止后续读取或输入。等待授权时其他已授权应用仍可操作。冲突操作不会同时派发。(verification: unit)
- AC5 — 追踪元数据能关联已完成的操作和后续错误，且不复制观察或输入中的隐私值。关闭追踪后不增加记录。(verification: unit)
- AC6 — 分开记录 macOS、Windows 和 Linux 打包版实机结果、模拟回放和模型回放。核对实际派发、用户活动与不支持的能力。(verification: device)

## 风险

指引无法强制约束独立的 Shell。各平台的支持范围取决于已安装的 SDK 和运行时。仅凭派发成功无法确认任务结果。
