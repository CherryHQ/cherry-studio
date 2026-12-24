# Agent Note: 所有沙箱适配器共用一条 home 目录读取规则

Status: implemented

[English](2026-12-08-agent-sandbox-home-read-policy.md) | 中文

## 问题

Cherry Support 的 shell 沙箱现在有两个适配器。它们读取同一份 `SandboxPolicy`，执行的读取规则却正好相反。

- [Claude Code 适配器](2026-11-26-builtin-agent-sandbox.md)只把 `filesystem.allowWrite` 交给 CLI。CLI 的沙箱可以读取整个磁盘，所以沙箱内的命令不弹卡就能打印 `~/.ssh`、`~/.aws` 或浏览器配置目录，输出会交给模型。基础 Spec 接受了这个风险，把读取限制放在范围之外。
- [Pi Durable 适配器](2026-12-01-pi-durable-agent-sandbox.md)在自己的代码里构建 MXC 读授权，未授权的读取一律拒绝。

`SandboxPolicy` 没有读取字段，所以读取规则由各个适配器自己决定。同一个 Agent 得到的保证取决于用户选了哪个运行时；下一个加进策略的字段，也可能只有一个适配器处理了。

## 决策

*策略。* `SandboxPolicy` 增加 `readablePaths`。两个运行时用同一个函数，在每个连接上计算一次，来源是：

- 所有可写路径：workspace、Agent 数据目录、该连接的临时目录，以及 overlay 的可写路径；
- Cherry 的日志目录；
- 每个可信 `PATH` 项（会话 `PATH` 经过 `trustedSandboxPath` 过滤后的结果），但指向 `/`、`$HOME` 本身或 `$HOME` 上级目录的项除外。这类项仍留在沙箱内命令查找程序用的 `PATH` 里，但不会变成读授权，所以登录 `PATH` 里列了 home 目录也不会因此放开它；
- git 的全局配置文件：`~/.gitconfig`，以及 `~/.config/git` 下的 `config`、`ignore` 和 `attributes`，因为 git 读不到全局配置时会直接报致命错误。这些配置通过 `include.path` 或 `includeIf` 引入的文件不在授权内：git 在沙箱里会失败，用户要么在 overlay 的 `readablePaths` 里声明该文件，要么批准出沙箱；
- overlay 新增的 `readablePaths` 字段。相对路径、`$HOME` 本身或 `$HOME` 的上级目录会被丢弃，与现有 `writablePaths` 的处理方式相同。

共用约定覆盖 home 目录：在每个适配器上，沙箱内的命令都读不到 `$HOME` 下不在 `readablePaths` 里、也不在其中某一项之下的内容。`$HOME` 之外由各适配器沿用自己的模型：CLI 的沙箱在那里仍然全部可读，MXC 仍然只有系统基线加上述授权。

*适配器自用的读取。* 适配器可以额外授予自己的后端运行所需的读取，在适配器旁边逐项列出并写明原因。MXC 适配器授予 macOS 上 `xcode-select -p` 选中的开发者目录，它位于 `$HOME` 之外。Claude Code 适配器不授予任何自用读取：`CLAUDE_CONFIG_DIR` 位于被拒读的 home 目录内，它的 shell 照样能运行。`$HOME` 内的自用读取会放宽 home 约定，所以这类路径必须进入 `readablePaths`。

*适配器。* Claude Code 适配器增加 `filesystem.denyRead: [$HOME]`，并在 `filesystem.allowRead` 里放入 `readablePaths` 中位于 `$HOME` 内的项。SDK 对 `allowRead` 的说明是：在 `denyRead` 范围内重新放行的路径，优先级高于 `denyRead`。MXC 适配器改为用 `readablePaths` 加自用读取构建读授权，不再维护自己的清单。MXC 会把同时授予读和写的路径变成只读，所以 workspace、Agent 数据目录、临时目录和 overlay 的可写路径仍然只作为写授权，适配器会丢掉落在任何写授权之内的读取项；写授权本身也允许 MXC 读取该路径。除此之外，写入和网络的翻译保持不变。

*让适配器保持同步。*

- 每个适配器解构 `SandboxPolicy` 的每个字段，并断言没有剩余字段（`rest satisfies Record<string, never>`）。策略新增字段后，没有点名它的适配器都会类型检查失败。
- 一张共用的策略用例表，对每条探测路径列出：是否可读、是否可写、是否允许联网。每个适配器的翻译结果换算成这三个答案后，必须与每一行一致。探测路径包括 workspace、Agent 数据目录和临时目录里的文件，它们必须保持可读可写。
- 一份共用的原生测试场景清单，在每个可用的后端上运行：读取 `$HOME` 下授权之外的文件、读取 workspace 里的文件、写入 `$HOME`、访问网络主机，以及运行 `git --version`、在 workspace 仓库里运行 `git status`、运行 `$HOME` 内某个可信 `PATH` 项上的二进制。

*设置校验。* `assertSandboxSettingsUnchanged` 已经把 flag 层以外任何设置层里的 `sandbox` 键视为改动，所以改写 `denyRead` 或 `allowRead` 的设置层会让本轮停止，不需要新增检查。

*环境变量。* 沙箱内的命令只继承 `PATH` 和共享的 `isSandboxSafeEnvKey` 放行的变量：用户名、home 目录、shell、语言区域和终端。Pi Durable 上 MXC 实例只拿到这些。Claude Code 的 CLI 进程本身需要服务商密钥和登录 shell 的环境，所以最终环境构建完成后，适配器把其中其余每个变量都以 `deny` 模式列进 `sandbox.credentials.envVars`，让沙箱内的命令看不到它们。CLI 为自己的沙箱代理设置的变量不受影响。

*引导。* CLI 对被拦截的文件读写只给出命令自己的报错，例如 `Operation not permitted`，没有可供网络 hook 读取的 `<sandbox_violations>` 条目。所以 Claude Code 适配器在带沙箱的会话的系统提示词末尾写明网络、写入和读取的限制以及出沙箱方式，Pi Durable 适配器则写在 `bash` 工具描述里。

*出沙箱和可用性。* 出沙箱的调用经批准后仍在宿主机上运行，读取和环境变量都不受限制。没有可用沙箱的连接不带读取规则，保持逐次审批。

## 已考虑的替代方案

- 用一个在 MXC 上运行的 Cherry MCP `bash` 工具替换 CLI 内置的 Bash，让两个运行时共用一个后端：Cherry 要维护一个 shell 工具（后台任务、工作目录跟踪、流式输出、超时），而这些 CLI 已经提供；模型使用非内置 Bash 时的表现也没有验证过。
- 在 Claude Code 上只屏蔽已知的密钥目录（`~/.ssh`、`~/.aws`、`~/.config/gh`）：改动更小，但清单之外的密钥照样可读，两个适配器仍然不一致。
- 让 MXC 改成"全部可读、列屏蔽清单"，与 CLI 保持一致：MXC 在 Windows 上拒绝 deny 覆盖规则，屏蔽清单也会漏掉没列出的密钥。
- 保持读取规则由各适配器决定，只在文档里说明差异：不用改代码，但 Claude Code 这一半仍保留基础 Spec 接受的风险，也没有任何机制防止两边跑偏。
- 把约定扩展到 `$HOME` 之外，在 Claude Code 上屏蔽 `/` 再放行系统路径：需要按平台列出 shell 用到的每个系统目录，而用户的密钥都在 `$HOME` 之下。
- 用 `GIT_CONFIG_GLOBAL=/dev/null` 代替授予 git 全局配置的读权限：CLI 的环境变量与出沙箱的命令共用，出沙箱的命令会因此丢掉用户的凭据助手；只在 MXC 上这样做，又会让两个运行时再次不一致。

## 影响

- 读取 `$HOME` 下配置或缓存的命令，在 Claude Code 上也会在沙箱里失败，例如 `gh` 读取它的 token、`npm` 读取 `~/.npm`，或者版本管理器 home 目录下的 shim。在 Claude Code 上使用 Support 的用户升级后会看到更多出沙箱卡片。失败本身不会提到沙箱，所以模型从系统提示词里得知限制和出沙箱方式。
- CLI 在沙箱内 shell 里运行的部分可能会读取 `$HOME` 下的内容，例如 CLI 配置目录里的 shell 快照。在 macOS 上用 Agent SDK 0.3.311 自带的 CLI 测过，不授予任何这类读取 shell 也能运行；以后的 CLI 版本如果需要，AC3 会失败。
- `allowRead` 优先于 `denyRead` 这一点来自 SDK 的 schema 说明，还没有在原生环境里运行过。Linux 使用 Bubblewrap，实现方式与 Seatbelt 不同。
- git 全局配置在两个运行时上都可读，其中存的凭据可能经命令输出到达模型。Pi Durable Spec 已经接受了这一点；在 Claude Code 上这个文件之前本来就可读。
- `$HOME` 之外的读取在两个运行时之间仍有差异，共用用例表在读取方面只覆盖 `$HOME` 内的探测路径。
- 本层依赖 Pi Durable 层提供的 MXC 适配器和共用的 `trustedSandboxPath`。

## 验证

- AC1 — `src/main/ai/runtime/claudeCode/sandboxSettings.ts` 与 `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts` 验证了 Claude Code 沙箱内 Bash 阻止读取 `$HOME` 下 `readablePaths` 之外的文件，同时允许读取 workspace、Agent 数据目录与 Cherry 日志目录。
- AC2 — `src/main/ai/runtime/piDurable/durableSandbox.ts` 与 `src/main/ai/runtime/piDurable/durableSandbox.native.test.ts` 在 Pi Durable MXC 上验证了一致的 `$HOME` 读取边界。
- AC3 — `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts` 与 `src/main/ai/runtime/piDurable/durableSandbox.native.test.ts` 验证了两个沙箱内的 `git --version`、workspace 仓库中的 `git status` 以及 `$HOME` 内可信 `PATH` 二进制执行。
- AC4 — `src/main/ai/toolApproval/sandboxPolicy.ts`、`src/main/ai/runtime/claudeCode/sandboxSettings.ts` 与 `src/main/ai/runtime/piDurable/durableSandbox.ts` 通过 `rest satisfies Record<string, never>` 强制穷举解构 `SandboxPolicy` 字段。
- AC5 — `src/main/ai/toolApproval/__tests__/sandboxAdapters.test.ts` 用共用读/写/网络策略表校验两个适配器的翻译结果。
- AC6 — `src/main/ai/toolApproval/sandboxPolicy.ts` 与 `src/main/ai/toolApproval/__tests__/sandboxPolicy.test.ts` 过滤掉 overlay `readablePaths` 与可信 `PATH` 中的相对路径、`/`、`$HOME` 及 `$HOME` 上级目录。
- AC7 — `src/main/ai/runtime/claudeCode/sandboxSettings.ts`、`src/main/ai/runtime/claudeCode/__tests__/sandboxSettings.test.ts`、`src/main/ai/runtime/piDurable/durableSandbox.ts` 与 `src/main/ai/toolApproval/__tests__/sandboxAdapters.test.ts` 保留了经批准 `dangerouslyDisableSandbox` 的宿主机读取，并在无可用沙箱时不附加读取规则。
- AC8 — `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts` 与 `src/main/ai/runtime/piDurable/durableSandbox.native.test.ts` 在 Linux 与 macOS 原生测试中覆盖相同的读/写/网络/git 场景。
- AC9 — `src/main/ai/toolApproval/sandboxPolicy.ts`、`src/main/ai/runtime/claudeCode/sandboxSettings.ts`、`src/main/ai/runtime/claudeCode/__tests__/sandboxSettings.test.ts`、`src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts`、`src/main/ai/runtime/piDurable/durableSandbox.ts` 与 `src/main/ai/runtime/piDurable/durableDesktop.test.ts` 验证沙箱内隐藏服务商密钥与登录 shell token，且 Claude Code 经批准出沙箱后仍可见。
- AC10 — `src/main/ai/runtime/claudeCode/settingsBuilder.ts`、`src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`、`src/main/ai/runtime/claudeCode/agentSessionWarmup.ts` 与 `src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts` 仅在沙箱可用时为 Claude Code 系统提示词追加限制与出沙箱说明。
