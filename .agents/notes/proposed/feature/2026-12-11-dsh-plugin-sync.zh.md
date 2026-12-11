# Agent Note: 将 DeepSeek Harness 插件同步到 Code Mate profile

Status: proposed

[English](2026-12-11-dsh-plugin-sync.md) | 中文

## Problem

DeepSeek Harness（DSH）按 profile 安装插件：`dsh plugin --profile <name> add` 把包记录在 `$DSH_HOME/profiles/<name>/package.json` 及其 `dsh.profile.bundles` 列表中，只有该 profile 会加载它。DSH Web 和 Desktop 的插件面板分别安装到 `web` 和 `desktop` profile。Code Mate 始终以 `dsh --profile acp` 启动，从不读取或修改其他 profile 的插件，因此用户已经安装的插件（例如 `@nanmicoder/dsh-agent-teams`）在 Code Mate 会话中会静默缺失。

已用 DSH 0.2.2-rc.5 与 `@nanmicoder/dsh-agent-teams@0.1.33` 复现，并按 Code Mate 的方式通过 ACP 启动 `--profile acp`：插件只在 `web` 中时，模型请求携带 23 个工具且没有 `agent_teams_*`；执行 `dsh plugin --profile acp add` 后携带 37 个工具，包含全部 14 个 `agent_teams_*` 工具。

## Proposal

- `DeepSeekHarnessService` 为受管 DSH home（`external.deepseek_harness.config`）提供只读插件清单。它不启动 DSH，读取 `profiles/*/package.json`，将 `acp` 的依赖报告为已安装到 Code Mate，并将其他 profile 中 `acp` 缺少的每个依赖报告为可同步，附带来源 profile 与声明的 spec。
- 同步操作通过已解析的 DSH 可执行文件运行 `dsh plugin --profile acp add --save-exact <spec>`，把选中的可同步插件逐个安装到 `acp`，使用受管 `DSH_HOME` 以及运行时已在使用的去除凭证的环境变量。主进程重新读取清单，只接受它判定为可同步的包名；渲染进程从不提供 spec。相对路径的 `file:` 或 `link:` spec 按其来源 profile 解析。每项结果报告成功或 DSH 的错误输出。
- 两个 IpcApi 路由分别暴露清单与同步操作。
- Code 页面的 DSH 配置面板新增“插件”区块：已安装插件、带来源 profile 的可同步插件、单个与全部同步操作、失败插件的错误信息，以及“已打开的会话需重启后才会加载同步的插件”的提示。
- 不在范围内、仍由 #22966 跟踪：移除、启用/停用、更新、从插件市场或任意 spec 安装，以及自动同步。

## Alternatives considered

- 每次启动前自动同步：否决，因为它会在没有用户操作的情况下把第三方代码加载进 Code Mate，在每次会话启动时写入用户的 DSH home，并让网络安装拖慢启动。
- 让 Code Mate 使用用户的 `web` 或 `desktop` profile 启动：否决，因为这些 profile 启动的是 Web 或 Desktop 应用，而不是 Code Mate 需要的 ACP 服务。
- 通过 home 级 `cordis.patch.yml` 插入插件：否决，因为 DSH 只从其安装目录和该 profile 自己的 `node_modules` 解析 bundle 包。
- 复制或软链接其他 profile 的 `node_modules`：否决，因为这会绕过 `dsh plugin` 执行的兼容性检查与 bundle 协调。
- #22966 所请求的完整插件管理器：延后；本变更解决已报告的缺口，该范围决定仍保持开放。

## Acceptance criteria

- AC1 — 当插件安装在 `web` 或 `desktop` 而不在 `acp` 中时，DSH 配置面板将其列为可同步并显示来源 profile，`acp` 中的插件列为已安装。（verification: unit + renderer）
- AC2 — 同步一个可同步插件会通过 `dsh plugin --profile acp add --save-exact` 将其加入 `profiles/acp/package.json`，并且新的 Code Mate DSH 会话会把该插件的工具暴露给模型。（verification: unit + Electron）
- AC3 — 同步路由拒绝不在其他 profile 中可同步的包名，且没有提供 spec 的输入。（verification: unit）
- AC4 — 安装失败时显示该插件的 DSH 错误，且不会中断或撤销其他选中的插件。（verification: unit + renderer）
- AC5 — 所有新增用户可见字符串在每个语言中都存在，且 i18n 检查通过。（verification: docs gate）

## Risks

- 同步后的插件在 Code Mate 的 DSH 进程中以会话权限运行。显式操作以及只允许同步用户已在 DSH 中安装的插件限定了这一风险。
- 价值仅在于 Web 界面的插件可以安装，但在 Code Mate 中不显示任何内容。DSH 的 ACP 服务不暴露 slash command，因此这类插件需要用自然语言触发。
- 安装需要网络访问以及 `PATH` 上的 `pnpm`；DSH 会报告缺少 `pnpm` 和版本不兼容，面板会显示该信息。
- 同步的版本不会跟随来源 profile 之后的升级；当 `acp` 已有该包时，来源中的新版本不会再次提供同步。
- 环境变量覆盖了 `DSH_HOME` 的智能体使用另一个 home，本面板不管理它。
