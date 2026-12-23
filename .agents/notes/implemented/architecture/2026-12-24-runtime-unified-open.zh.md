# Agent Note: 统一运行时打开与已实测能力声明

Status: implemented

[English](2026-12-24-runtime-unified-open.md) | 中文

## 问题

`AgentRuntime` 此前仅定义了 `open(ref)` 和 `shutdown()`，导致各适配器入口不统一，且调用方无法在 `open()` 时传入最新的会话配置。在 `@cherrystudio/agent-runtime-acp` 中，`AcpThreadHandle<Desktop>` 将外部调用方与桌面端拆分成两条路径，外部 `open()` 跳过 `session/resume` 并在活跃会话上忽略配置变化。缺少经过实测的拒绝选项与 MCP 恢复语义（`replace`、`merge`、`reuse`）声明时，宿主容易静默丢弃选项或在共享/活跃进程恢复时泄漏旧 MCP 端点。

## 决策

在 `@cherrystudio/agent-runtime` 中扩展 `AgentRuntime<CreateOptions, OpenOptions, Handle>`，增加可选的 `capabilities`、可选的 `create(options)` 和 `open(ref, options?)`，同时通过参数逆变兼容仅实现 `open` 的既有运行时。

从 `@cherrystudio/agent-runtime` 及其浏览器安全的 `./cli` 入口导出 `RuntimeCapabilities`（`refusedOptions`、`resumeSemantics`、`mcpTransports`、`mcpToolsListChanged`），并提供 `findRefusedRuntimeOption`、`hasMcpServerCredentials`、`compareMcpServerSets` 和 `canReuseProcessOnResume` 纯函数。

将 `@cherrystudio/agent-runtime-acp` 统一为单一 `AcpThreadHandle` 形态，移除 `<Desktop>` 类型分叉。在 `AcpRuntimeOptions` 中支持可选的 `harness` 与 `capabilities`，在 `open(thread, configuration?)` 中支持调用点传入配置，让外部与桌面端共享相同的 `session/resume` / `session/load` 协商逻辑，在建立原生连接前拒绝已声明的 `refusedOptions`，并对不兼容的活跃会话 MCP 变更返回 `fresh-process-required`。

为已实测的 ACP CLI 预设声明 `capabilities`（`copilot`、`kimi`、`minimax`、`antigravity`、`vibe`、`poolside` 为 `replace`；`goose` 为 `merge`；`qwen`、`zcode` 为 `reuse`），并在桌面端 `AcpConnection` 中限制非 `replace` 预设在恢复会话时复用共享进程，改为使用新进程恢复。

同步对齐 `@cherrystudio/agent-runtime-claude-code`（`open(thread, options?)` 与 `claudeCodeCapabilities`）、`@cherrystudio/agent-runtime-pi`（`createPiRuntime()` 与 `piRuntimeCapabilities`）、`@cherrystudio/agent-runtime-pi-durable`（`piDurableRuntimeCapabilities`）、`@cherrystudio/agent-runtime-codex`（`codexRuntimeCapabilities`）与 `@cherrystudio/agent-runtime-cursor`（`cursorRuntimeCapabilities`）。

## 考虑过的替代方案

大而全的推测性能力矩阵会引入未经验证的布尔标志并掩盖原生差异。继续保留桌面端专有的 ACP 钩子会让外部与桌面端恢复语义持续分叉。未来引入外部 MCP Gateway 可以降低配置变更频率，但当调用方直接挂载 MCP 服务时，运行时自身仍必须提供诚实的恢复语义。

## 影响

未验证的 Harness 省略 `resumeSemantics`，在恢复且 MCP 变更时保守隔离。预设只记录有直接实测证据的模式，后续新增支持共享恢复的预设前需先完成实测。现有直接接口（`startPiSession`、`startPiRpc`、`connectAcpStdio`）保持向后兼容。

## 验证

- AC1 — `pnpm --filter @cherrystudio/agent-runtime test`：`packages/agent-runtime/tests/capabilities.test.ts` 验证 `AgentRuntime` 泛型型变、含 `mcpServerCredentials` 的前置 `findRefusedRuntimeOption` 校验，以及 `canReuseProcessOnResume` 在 `replace`、`merge`、`reuse` 和未声明能力下的行为（58/58 通过）。
- AC2 — `pnpm test:agent-runtime-acp packages/agent-runtime-acp/tests/runtime.test.ts packages/agent-runtime-acp/tests/lifecycle.test.ts packages/agent-runtime-acp/tests/desktopWire.test.ts`：验证统一后的 `AcpThreadHandle`、带调用点配置的 `open(thread, options)` 与 `session/resume` / `preferredRestore: 'load'` 协商、连接前 `refusedOptions` 拒绝，以及不兼容活跃 MCP 变更返回 `fresh-process-required`（84/84 通过）。
- AC3 — `pnpm test:main src/main/ai/runtime/__tests__/connections.test.ts -t "applies verified MCP resume semantics|shares compatible|isolates .* browser credentials"`：验证桌面端 `AcpConnection` 恢复会话时对 `copilot`（`replace`）继续共享进程，对 `goose`（`merge`）与 `qwen`（`reuse`）改用新进程（15/15 通过）。
- AC4 — `pnpm --filter @cherrystudio/agent-runtime-pi exec vitest run tests/rpc.test.ts`（16/16 通过）、`pnpm test:agent-runtime-claude-code packages/agent-runtime-claude-code/tests/runtime.test.ts -t "opens a saved Claude thread with call-site options"`（通过），以及各包 typecheck 与 `pnpm typecheck:node` / `pnpm typecheck:web` 验证 Claude Code、Pi、Pi Durable、Codex 和 Cursor 的契约对齐。
