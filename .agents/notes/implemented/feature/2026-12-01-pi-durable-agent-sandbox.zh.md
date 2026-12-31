# Agent Note: 通过 MXC 后端把 Pi Durable 上 Cherry Support 的 Bash 放进沙箱

Status: implemented

[English](2026-12-01-pi-durable-agent-sandbox.md) | 中文

## 问题

Cherry Support 可以运行在 `claude-code` 或 `pi-durable` 运行时上。[基础沙箱策略](2026-11-26-builtin-agent-sandbox.md)及其[平台可用性规则](2026-11-28-agent-sandbox-platform-availability.md)只作用于 Claude Code 适配器，由它把策略交给 Claude Code CLI 自带的沙箱。在 Pi Durable 上，Support 在 Full Access 之外的每条 Bash 调用都要审批：共享的审批决策在 `default` 和 `acceptEdits` 下会拦下每一次 `bash` 调用，也没有任何信息告诉它某条命令已被隔离。

Pi Durable 自己没有沙箱。它的 `bash` 工具通过会话的 `ExecutionEnv` 执行每条命令，也就是一个在宿主机上启动 shell 的 `NodeExecutionEnv`。工具的 `prepare` 钩子可以改命令、工作目录和环境变量，但改不了命令在哪里运行。

Cherry 已经带有一个进程沙箱：`@cherrystudio/sandbox`（[#21006](https://github.com/CherryHQ/cherry-studio/pull/21006)）驱动微软的 MXC SDK，在 macOS 上用 Seatbelt，在 Linux 上用 Bubblewrap，在 Windows 上用 ProcessContainer。目前只有沙箱诊断对话框在用它。它的规则和 Claude Code CLI 的沙箱有三点不同，决定了本 Spec 的设计：

- 读取默认拒绝，除非授权。只有可执行文件、被授权的路径和后端的系统基线可读。
- 网络在所有平台上都是 `deny`。按主机和端口放行的 `proxy` 模式只有 macOS 有，而且被拒的目标不会回报给宿主。
- 不继承宿主的环境变量。调用方要显式传入每一个变量。

## 决策

范围是 Pi Durable 上的 Support。其他 Agent 保持现状，直到有 Agent 声明沙箱 overlay。

*可用性。* 为声明了沙箱 overlay 的 Agent 构建 Pi Durable 连接时，Cherry 用该会话将要使用的命令规格探测 MXC 后端。只有探测返回 `ready` 时才算沙箱可用。`unavailable`、`setup-required` 和探测抛错都算不可用，`resolveSandboxPolicy` 和 Claude Code 一样接收这个结果。Cherry 从不执行需要管理员权限的 Windows 主机准备。沙箱不可用时记录原因，会话保持逐次审批。和 Claude Code 一样，原生 Windows 不经探测直接视为不可用：Git Bash 在 ProcessContainer 里的表现还没有验证，而且 MXC 在 Windows 上会拒绝 deny 覆盖规则。WSL2 按 Linux 规则处理。

*执行。* 在启用了沙箱的连接上，Cherry 包装 Pi Durable 的 `bash` 工具。没有设置 `dangerouslyDisableSandbox` 的调用使用另一个 `ExecutionEnv`：它的 `exec` 为每条命令启动一个 MXC 实例，文件相关的方法转给会话原有的 `NodeExecutionEnv`，所以 `read`、`edit`、`write` 工具仍按各自的审批规则处理。实例在会话 workspace 里用会话的 bash 以 `-c` 执行命令，使用 `network: deny`，不开 RPC 通道。stdout 和 stderr 一到就流向工具输出，退出码取自实例的完成结果。工具超时作为实例的生命期上限，调用被中止时停止实例。输出超过 `bash` 工具的保留上限时，完整输出还会写进授权范围之外的宿主机临时文件，结果中会像宿主机执行时一样给出文件路径。输出超过实例字节上限的命令会被停止，结果中会注明。

*文件系统授权。* 写权限授予基础策略的可写路径：workspace、Agent 数据目录、该连接专属的临时目录，以及 overlay 的可写路径。读权限授予 Cherry 的日志目录、shell 可执行文件、可信 `PATH` 上的每个目录、macOS 上 `xcode-select -p` 选中的开发者工具（`/usr/bin/git` 等工具只是加载它们的跳板），以及 git 的全局配置文件（`~/.gitconfig` 和 `~/.config/git` 下的 `config`、`ignore`、`attributes`），因为 git 读不到全局配置时会直接报致命错误。MXC 会把同时授予读和写的路径当作只读，所以可写路径只作为写权限授予一次，命令也因此可以读取它们。可信 `PATH` 是会话 `PATH` 经过 `trustedSandboxPath` 过滤后的结果：去掉空项、相对项和位于可写路径里的项（无论是写法本身在可写路径里，还是经软链解析到可写路径里），因此会话放进去的二进制既不会被授权，也不会被执行。用户 home 目录的其余部分不可读。需要读取这些授权之外的凭据或配置的命令（例如 `gh` 读取它的 token）会在沙箱里失败，需要出沙箱。

*环境变量。* 沙箱内的调用不弹卡片，输出又会交给模型，所以它只从会话的 shell 环境里拿到白名单内的变量：`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`LANGUAGE`、`LC_*`、`TERM`、`TZ` 和 `COLORTERM`。`PATH` 是可信 `PATH`，`TMPDIR`、`TMP` 和 `TEMP` 指向该连接的临时目录。需要其他变量（例如 token）的命令需要出沙箱，出沙箱的调用使用完整环境。

*出沙箱。* 在启用了沙箱的连接上，包装后的 `bash` 工具多一个可选的布尔参数 `dangerouslyDisableSandbox`。设置为 `false` 以外任何值的调用，经未包装的原工具在宿主机上运行，审批事实把它标记为出沙箱。随后由现有的 `sandbox-escape` 规则发起审批，理由说明该命令会离开沙箱；按基础策略，Full Access 下不弹卡片。工具说明写明：命令运行时没有网络，也读不到 home 目录的大部分内容；需要这两者的命令要带上 `dangerouslyDisableSandbox: true` 重新执行，这会请求用户审批。由于 MXC 后端不回报被拒的主机，这段引导始终存在，而不是在被拒之后才追加。

*审批。* `readPiApprovalFacts` 把连接的沙箱状态传给共享守卫表，因此 `support-bash`、`support-sandboxed-bash-headless` 和 `sandbox-escape` 的行为与 Claude Code 上相同。在 `default` 和 `acceptEdits` 下，不出沙箱的 `bash` 调用自动批准。plan 模式下所有 shell 调用保持现有行为，无人值守或没有响应者的轮次仍拒绝沙箱内的 Bash。PowerShell 保持逐次审批。

*设置校验。* Pi Durable 不会加载能改变沙箱的设置层级：每次调用的规格都由 Cherry 构建。因此没有与 Claude Code `get_settings` 校验对应的检查。

## 已考虑的替代方案

- `@anthropic-ai/sandbox-runtime`：Claude Code CLI 使用的包。它会在 #21006 之外再引入一套平台覆盖不同、策略格式也不同的沙箱后端。
- 在 `prepare` 里把命令改写为启动 `sandbox-exec` 或 `bwrap`：重复了 MXC 已经维护的各平台配置，而且没有 Windows 方案。
- 把整个 `ExecutionEnv` 放进沙箱：文件工具已经有按允许根目录的审批，每次读文件启动一个 MXC 实例会拖慢所有工具调用。
- 像 Claude Code 沙箱那样允许读取全盘、屏蔽敏感目录：MXC 在 Windows 上拒绝 deny 覆盖规则，两个平台的行为会不一致，而且屏蔽列表漏掉的密钥照样可读。
- 单独加一个不受沙箱限制的工具，例如 `bash_unsandboxed`：模型要在两个 shell 工具之间选择，出沙箱规则也要多认一个工具名。
- 让沙箱包回报被拒的主机，像 Claude Code 那样只在被拒后追加引导：只覆盖 macOS 代理模式和遵守代理变量的客户端，而且要先改这个包。

## 验证

- AC1 — `src/main/ai/runtime/piDurable/durableSandbox.ts`、`src/main/ai/runtime/piDurable/durableSandbox.native.test.ts` 和 `src/main/ai/runtime/piDurable/durableDesktop.ts` 验证免审批卡的沙箱内 Support Bash 执行、读写授权边界、断网以及可信 `PATH` 执行。
- AC2 — `src/main/ai/runtime/piDurable/durableSandbox.ts`、`src/main/ai/runtime/piDurable/durableSandbox.native.test.ts`、`src/main/ai/toolApproval/piToolGate.ts` 和 `src/main/ai/runtime/piDurable/piApprovalFacts.test.ts` 验证 `dangerouslyDisableSandbox` 出沙箱审批、拒绝拦截与 Full Access 跳过卡片。
- AC3 — `src/main/ai/runtime/piDurable/durableSandbox.ts`、`src/main/ai/runtime/piDurable/durableDesktop.test.ts` 和 `src/main/ai/runtime/piDurable/durableSandbox.native.test.ts` 在 MXC 探测返回 `unavailable`、`setup-required` 或抛错时回退至未包装逐次审批并记录原因。
- AC4 — `src/main/ai/toolApproval/piToolGate.ts` 和 `src/main/ai/runtime/piDurable/piApprovalFacts.test.ts` 保留 plan 模式、无界面与无响应者轮次对沙箱 Bash 的处理规则。
- AC5 — `src/main/ai/runtime/piDurable/durableSandbox.ts` 和 `src/main/ai/runtime/piDurable/durableSandbox.native.test.ts` 验证命令超时、中止时停止 MXC 实例以及退出前的流式输出。
- AC6 — `src/main/ai/toolApproval/sandboxPolicy.ts`、`src/main/ai/toolApproval/__tests__/sandboxPolicy.test.ts` 和 `src/main/ai/runtime/piDurable/durableSandbox.native.test.ts` 验证 `trustedSandboxPath` 过滤空项、相对项和可写目录内的 `PATH` 项。
- AC7 — `src/main/ai/runtime/piDurable/durableSandbox.native.test.ts` 覆盖 Bubblewrap 可用与不可用的 Linux 路径。
- AC8 — `src/main/ai/runtime/piDurable/durableSandbox.ts`、`src/main/ai/runtime/piDurable/durableDesktop.test.ts` 和 `src/main/ai/runtime/piDurable/piApprovalFacts.test.ts` 不探测即排除原生 Windows，并保持 Assistant、Doctor、用户智能体及 PowerShell 行为不变。
- AC9 — 已在 PR #26062 中交付，在 `src/main/ai/runtime/piDurable/durableSandbox.ts` 中常驻 `dangerouslyDisableSandbox: true` 出沙箱引导，并同步记录于 `docs/dev/references/ai/tool-approval.md`。

## 后果

- 最小读授权会让读取 `$HOME` 下配置的命令失败（例如 `~/.gitconfig`），也会让经 shim 指向未授权目录的二进制失败（例如版本管理器的安装目录）。模型能看到失败并请求出沙箱；AC1 和 AC9 会衡量 Support 的命令有多常遇到这种情况。
- 每条命令都启动一个新的 MXC 实例。这条路径的启动开销还没有测过，会加到每次 Bash 调用上。
- 停止后 MXC 把进程树报告为 `unverified`：脱离的子进程可能比命令活得更久。在 macOS 上授权按路径生效，所以授权目录里已有的硬链接可以访问外部文件，可写目录也允许 Unix socket。这使基础策略中禁止 Unix socket 的约定在 macOS 的这个后端上不成立；之所以接受，是因为默认的可写路径里没有宿主服务的 socket。
- git 全局配置文件在沙箱里可读，其中如果存了凭据，可能经命令输出到达模型，断网挡不住这条路径。
- 实现依赖本 stack 中 Claude Code 各层提供的 overlay 和可用性输入，并把 `trustedSandboxPath` 从 Claude Code 适配器移到共享的沙箱代码里。
- 在后续 Spec 验证 Git Bash 在 ProcessContainer 中可用之前，使用 Pi Durable 上 Support 的 Windows 用户看不到变化。
