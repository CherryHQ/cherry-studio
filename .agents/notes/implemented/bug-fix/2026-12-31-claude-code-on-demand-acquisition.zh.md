# Agent Note: 按需获取托管的 Claude Code 运行时

Status: implemented

[English](2026-12-31-claude-code-on-demand-acquisition.md) | 中文

## Problem

在 [#31308](https://github.com/CherryHQ/cherry-studio/issues/31308) 中，新配置或升级后的配置会在启动时下载托管的 Claude Code 运行时，即使没有使用 Claude Code 智能体。`ClaudeCodeBinaryService.onAllReady()` 调用 `ensure()`，可能创建暂存目录、查询下载地区并获取固定版本的 CLI。已有测试明确要求这种预先获取行为。

## Decision

移除服务在启动时获取运行时的钩子。会话验证仍等待 `ensureExecutable()`，Claude Code 输入区和运行时操作仍保留原有的 `ensure` 请求及显式 `retry` 请求。状态查询保持只读。

旧运行时版本由现有的安装成功路径和已安装状态下的 `ensure()` 路径清理。仅启动应用不再触发该清理。服务仍会在关闭时取消按需启动的获取操作。

## Alternatives considered

- 增加偏好设置会为已有按需调用方的获取路径引入状态和用户界面。
- 启动时检测已配置的 Claude Code 智能体，仍会在使用智能体前下载。
- 保留独立的启动清理钩子，会继续为未使用的运行时修改磁盘。现有的按需清理已足以完成此修复。

## Consequences

未使用 Claude Code 的配置可避免该运行时在启动时获取文件和查询地区。首次使用可能需要等待安装，已安装的旧版本也可能保留到下一次显式获取。原有的完整性校验、并发下载共享、重试行为和已安装运行时复用仍由同一服务处理。

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/claudeCode/__tests__/ClaudeCodeBinaryService.test.ts src/main/ai/runtime/claudeCode/__tests__/ClaudeCodeRuntimeDriver.validateSession.test.ts src/main/services/cliHost/__tests__/CodeCliService.test.ts src/main/services/cliHost/__tests__/LocalAgentInstallService.test.ts` 的 230 项测试通过，覆盖启动时无暂存或网络副作用，以及随后显式安装。新增启动断言在基线上因状态为 `downloading` 失败，移除钩子后因状态为 `missing` 通过。
- Regression — `pnpm test:renderer src/renderer/pages/agents/__tests__/ClaudeCodeDownloadStatus.test.tsx src/renderer/pages/agents/__tests__/AgentComposerSlot.test.tsx` 的 9 项测试通过，覆盖消费方的下载和重试控件。
- Regression — 两次隔离的 macOS Electron 运行采用相同的离线压缩包和固定地区夹具。基线在启动时尝试两个注册表来源并进入网络错误。候选版本保持缺失状态且未尝试获取，随后显式 ensure 和 retry 均启动获取。未下载或运行生产 CLI。
