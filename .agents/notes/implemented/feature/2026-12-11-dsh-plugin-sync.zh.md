# Agent Note: 将 DeepSeek Harness 插件同步到 Code Mate profile

Status: implemented

[English](2026-12-11-dsh-plugin-sync.md) | 中文

## Problem

DeepSeek Harness（DSH）按 profile 安装插件：`dsh plugin --profile <name> add` 把包记录在 `$DSH_HOME/profiles/<name>/package.json` 及其 `dsh.profile.bundles` 列表中，只有该 profile 会加载它。DSH Web 和 Desktop 的插件面板分别安装到 `web` 和 `desktop` profile。Code Mate 默认以 `dsh --profile acp` 启动，此前从不读取或修改其他 profile 的插件，因此用户已经安装的插件（例如 `@nanmicoder/dsh-agent-teams`）在 Code Mate 会话中会静默缺失。

已用 DSH 0.2.2-rc.5 与 `@nanmicoder/dsh-agent-teams@0.1.33` 复现，并按 Code Mate 的方式通过 ACP 启动 `--profile acp`：插件只在 `web` 中时，模型请求携带 23 个工具且没有 `agent_teams_*`；执行 `dsh plugin --profile acp add` 后携带 37 个工具，包含全部 14 个 `agent_teams_*` 工具。

## Decision

- `DeepSeekHarnessService.listPlugins()` 不启动 DSH，读取受管 DSH home（`external.deepseek_harness.config`）的 `profiles/*/package.json`。只有被 DSH 激活为 bundle（`dsh.profile.bundles`）的依赖才算插件。`acp` 中已激活的 bundle 为已安装。其他 profile 中已激活的 bundle 只有在 `acp` 完全没有声明该依赖名时才可同步，因此 `acp` 中已声明但未激活的包永远不会被替换。Desktop 优先于 Web，其余 profile 按字母顺序。展示的 spec 不含 URL 用户信息。
- `DeepSeekHarnessService.syncPlugins(names)` 重新读取各 profile，只接受它判定为可同步的包名，并使用受管 `DSH_HOME` 和去除凭证的环境变量，逐个运行 `dsh plugin --profile acp add --save-exact <spec>`。spec 沿用 DSH 自己重新添加已记录依赖时的规则：本地路径按来源 profile 解析，去掉 URL 用户信息，依赖名与已安装包名不同时保留为别名。每次安装在独立的进程组中运行；超过五分钟时，会在调用返回前终止整个进程树（包括 pnpm）。
- IpcApi 路由 `deepseek_harness.plugin.list` 和 `deepseek_harness.plugin.sync` 暴露这两个操作；渲染进程只传递包名。
- 智能体服务下的 DeepSeek Harness 页面提供“插件”对话框：可同步插件及其来源 profile、已安装插件、单个同步与全部同步、失败行下方的 DSH 错误，以及“已打开的会话需重启后才会加载同步的插件”的提示。
- 不在范围内、仍由 #22966 跟踪：移除、启用/停用、更新、从插件市场或任意 spec 安装，以及自动同步。

## Alternatives considered

- 每次启动前自动同步：否决，因为它会在没有用户操作的情况下把第三方代码加载进 Code Mate，在每次会话启动时写入用户的 DSH home，并让网络安装拖慢启动。
- 让 Code Mate 使用用户的 `web` 或 `desktop` profile 启动：否决，因为这些 profile 启动的是 Web 或 Desktop 应用，而不是 Code Mate 需要的 ACP 服务。
- 通过 home 级 `cordis.patch.yml` 插入插件：否决，因为 DSH 只从其安装目录和该 profile 自己的 `node_modules` 解析 bundle 包。
- 复制或软链接其他 profile 的 `node_modules`：否决，因为这会绕过 `dsh plugin` 执行的兼容性检查与 bundle 协调。
- #22966 所请求的完整插件管理器：延后；本变更解决已报告的缺口，该范围决定仍保持开放。

## Consequences

- 同步后的插件在 Code Mate 的 DSH 进程中以会话权限运行。显式操作以及只允许同步用户已在 DSH 中安装的插件限定了这一风险。
- 价值仅在于 Web 界面的插件可以安装，但在 Code Mate 中不显示任何内容。DSH 的 ACP 服务不暴露 slash command，因此插件需要用自然语言触发。
- 安装需要网络访问以及 `PATH` 上的 `pnpm`；DSH 对缺少 `pnpm`、包不存在或版本不兼容给出的信息会显示在该插件行下方。需要在 URL 中内嵌凭证的来源会安装失败，除非安装器能以其他方式完成认证，这与 DSH 重新添加此类依赖时一致。
- 同步的版本不会跟随来源 profile 之后的升级；当 `acp` 已声明该包时，来源中的新版本不会再次提供同步。
- 环境变量覆盖了 `DSH_HOME`、或保存的参数选择了其他 profile 的智能体，读取的是本对话框不管理的 home 或 profile。

## Verification

- AC1 — `pnpm exec vitest run src/main/services/deepSeekHarness/__tests__/plugins.test.ts src/renderer/pages/localAgents/components/__tests__/DeepSeekHarnessPlugins.test.tsx` 以及使用隔离 DSH home 的 Electron 验证：来自 `web` 和 `desktop` 的插件显示来源 profile 与版本，同步成功的插件移入已安装列表。
- AC2 — `DeepSeekHarnessService.test.ts` › plugin sync 以及使用 DSH 0.2.2-rc.5 的 Electron 验证：全部同步以相同依赖名把 `@nanmicoder/dsh-agent-teams` 加入 `profiles/acp/package.json` 并激活；新建的 Code Mate DSH 会话的模型请求从变更前的 28 个工具（无 `agent_teams_*`）变为 42 个工具，包含 14 个 `agent_teams_*`。
- AC3 — `plugins.test.ts` 与 `DeepSeekHarnessService.test.ts`：未知包名不会运行 `dsh`，清单和安装参数都不包含 URL 用户信息。
- AC4 — `DeepSeekHarnessService.test.ts`、`DeepSeekHarnessPlugins.test.tsx` 以及 Electron 验证：不存在的包的 registry 404 显示在其所在行下方，另一个插件仍完成安装。
- AC5 — `pnpm i18n:check`：所有语言在新增渲染进程与主进程字符串后均通过。
- AC6 — `DeepSeekHarnessService.test.ts` › stops the whole install process group on timeout：进程组在调用返回前、排队的重试启动前收到 SIGTERM 与 SIGKILL。
