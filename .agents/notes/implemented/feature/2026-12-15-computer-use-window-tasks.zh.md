# Agent Note: 保留 Computer Use 操作意图并绑定目标窗口

Status: implemented

[English](2026-12-15-computer-use-window-tasks.md) | 中文

## 问题

即使用户指定用 Computer Use 处理大型邮箱，模型也可能只查看一次界面就转用 Shell 脚本。前台窗口变化还可能让后续操作落到其他窗口。逐页输出全部辅助功能节点，既不利于批量检查，也难以让模型只看到已核验的结果。

## 决策

在追问和上下文压缩后保留用户为当前任务指定的操作方式。在已启用的 Automation REPL 描述中说明失败恢复流程，在技能中介绍如何在资源限制内采集数据。技能出现在目录中或智能体自行阅读技能，均不代表用户指定了操作方式。切换指定方式前先询问用户。独立获权的工具仍然可用。

基于 [SDK 提案](https://github.com/CherryHQ/cherry-computer-use/pull/42) 扩展现有 QuickJS 宿主。根据客户端和运行时探测能力。将窗口绑定到已授权的应用会话，操作前重新定位控件，保留观察不完整的证据。允许程序用 `emit: false` 隐藏观察正文。保留操作回执、错误和停止决定。在访问缓存数据或派发输入前复查[应用授权](../../implemented/feature/2026-11-13-computer-use-app-approval.md)。不同所有者之间有冲突的桌面操作串行执行，等待授权时释放队列。

## 考虑过的替代方案

模式选择器增加了偏好设置，也无法表达仅对单次任务有效的指令。Shell 过滤器难以可靠判断命令意图。把原生客户端交给客体程序会绕过宿主检查。

## 影响

指引无法强制约束独立的 Shell。各平台的支持范围取决于已安装的 SDK 和运行时。仅凭派发成功无法确认任务结果。

## 验证

- AC1 — `packages/aiCore/src/core/context/prompts.ts`、`src/main/ai/mcp/servers/automationRepl.ts`、`src/main/ai/mcp/servers/__tests__/automationRepl.test.ts`、`src/main/ai/tools/automationRepl.ts`、`src/main/ai/tools/adapters/aiSdk/builtin/__tests__/AutomationReplTools.test.ts` 与 `resources/skills/cherry-computer/SKILL.md` 在启用时保留跨轮操作方式与恢复指引，关闭时省略指引，并保持 Bash 独立可用。
- AC2 — `src/main/services/ComputerUseService.ts`、`src/main/services/automation/ComputerWindow.ts`、`src/main/services/automation/ComputerAutomationSession.ts`、`src/main/services/automation/__tests__/ComputerAutomationSession.test.ts` 与 `resources/skills/cherry-computer/references/windows.md` 实现了能力探测、窗口清单、窗口内查询、控件定位、AX 变化核验、目标失效闭环拒绝及旧客户端回退。
- AC3 — `src/main/services/automation/AutomationReplService.ts`、`src/main/services/automation/ComputerAutomationSession.ts` 与 `src/main/services/automation/__tests__/ComputerAutomationSession.test.ts` 验证了 `emit: false` 选择性输出、分页提示/错误/回执保留以及不完整覆盖如实报告。
- AC4 — `src/main/services/ComputerUseApproval.ts`、`src/main/services/ComputerUseService.ts`、`src/main/services/__tests__/ComputerUseService.approval.test.ts` 与 `src/main/services/__tests__/ComputerUseService.control.test.ts` 验证了撤权/取消/停止拦截、等待授权时不阻塞其他已授权应用，以及冲突桌面操作的串行派发。
- AC5 — `src/main/services/automation/AutomationReplService.ts`、`src/main/services/automation/utilityEntries/AutomationKernel.ts`、`src/main/ai/streamManager/AiStreamManager.ts` 与 `src/main/services/automation/__tests__/ComputerAutomationSession.test.ts` 验证了不复制隐私观察/输入值的追踪关联以及关闭追踪时无额外记录。
- AC6 — `src/main/services/automation/README.md`、`src/main/services/ComputerUseService.ts` 与 `src/main/services/automation/__tests__/ComputerAutomationSession.test.ts` 记录了运行时能力探测，并将模拟回放与平台实机结果分开记录。
