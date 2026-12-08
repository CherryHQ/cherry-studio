# Agent Note: 所有沙箱适配器共用一条 home 目录读取规则

Status: proposed

[English](2026-12-08-agent-sandbox-home-read-policy.md) | 中文

## 问题

Cherry Support 的 shell 沙箱现在有两个适配器。它们读取同一份 `SandboxPolicy`，执行的读取规则却正好相反。

- [Claude Code 适配器](2026-11-26-builtin-agent-sandbox.md)只把 `filesystem.allowWrite` 交给 CLI。CLI 的沙箱可以读取整个磁盘，所以沙箱内的命令不弹卡就能打印 `~/.ssh`、`~/.aws` 或浏览器配置目录，输出会交给模型。基础 Spec 接受了这个风险，把读取限制放在范围之外。
- [Pi Durable 适配器](2026-12-01-pi-durable-agent-sandbox.md)在自己的代码里构建 MXC 读授权，未授权的读取一律拒绝。

`SandboxPolicy` 没有读取字段，所以读取规则由各个适配器自己决定。同一个 Agent 得到的保证取决于用户选了哪个运行时；下一个加进策略的字段，也可能只有一个适配器处理了。

## 提案

*策略。* `SandboxPolicy` 增加 `readablePaths`。两个运行时用同一个函数，在每个连接上计算一次，来源是：

- 所有可写路径：workspace、Agent 数据目录、该连接的临时目录，以及 overlay 的可写路径；
- Cherry 的日志目录；
- 每个可信 `PATH` 项（会话 `PATH` 经过 `trustedSandboxPath` 过滤后的结果）；
- git 的全局配置文件：`~/.gitconfig`，以及 `~/.config/git` 下的 `config`、`ignore` 和 `attributes`，因为 git 读不到全局配置时会直接报致命错误；
- overlay 新增的 `readablePaths` 字段。相对路径、`$HOME` 本身或 `$HOME` 的上级目录会被丢弃，与现有 `writablePaths` 的处理方式相同。

共用约定覆盖 home 目录：在每个适配器上，沙箱内的命令都读不到 `$HOME` 下不在 `readablePaths` 里、也不在其中某一项之下的内容。`$HOME` 之外由各适配器沿用自己的模型：CLI 的沙箱在那里仍然全部可读，MXC 仍然只有系统基线加上述授权。

*适配器自用的读取。* 适配器可以额外授予自己的后端运行所需的读取，在适配器旁边逐项列出并写明原因。MXC 适配器已经授予 macOS 上 `xcode-select -p` 选中的开发者目录。如果 CLI 会在沙箱内的 shell 里加载 shell 快照，Claude Code 适配器就加上 CLI 配置目录下的快照目录。Cherry 把 `CLAUDE_CONFIG_DIR` 设在自己的用户数据目录下，在 macOS 上它位于 `$HOME` 之内。

*适配器。* Claude Code 适配器增加 `filesystem.denyRead: [$HOME]`，并在 `filesystem.allowRead` 里放入 `readablePaths` 中位于 `$HOME` 内的项和自用读取。SDK 对 `allowRead` 的说明是：在 `denyRead` 范围内重新放行的路径，优先级高于 `denyRead`。MXC 适配器改为用 `readablePaths` 加自用读取构建读授权，不再维护自己的清单。写入和网络的翻译保持不变。

*让适配器保持同步。*

- 每个适配器解构 `SandboxPolicy` 的每个字段，并断言没有剩余字段（`rest satisfies Record<string, never>`）。策略新增字段后，没有点名它的适配器都会类型检查失败。
- 一张共用的策略用例表，对每条探测路径列出：是否可读、是否可写、是否允许联网。每个适配器的翻译结果换算成这三个答案后，必须与每一行一致。
- 一份共用的原生测试场景清单，在每个可用的后端上运行：读取 `$HOME` 下授权之外的文件、读取 workspace 里的文件、写入 `$HOME`、访问网络主机，以及运行 `git --version`、在 workspace 仓库里运行 `git status`、运行 `$HOME` 内某个可信 `PATH` 项上的二进制。

*设置校验。* `assertSandboxSettingsUnchanged` 已经把 flag 层以外任何设置层里的 `sandbox` 键视为改动，所以改写 `denyRead` 或 `allowRead` 的设置层会让本轮停止，不需要新增检查。

*出沙箱和可用性。* 出沙箱的调用经批准后仍在宿主机上运行，读取不受限制。没有可用沙箱的连接不带读取规则，保持逐次审批。

## 已考虑的替代方案

- 用一个在 MXC 上运行的 Cherry MCP `bash` 工具替换 CLI 内置的 Bash，让两个运行时共用一个后端：Cherry 要维护一个 shell 工具（后台任务、工作目录跟踪、流式输出、超时），而这些 CLI 已经提供；模型使用非内置 Bash 时的表现也没有验证过。
- 在 Claude Code 上只屏蔽已知的密钥目录（`~/.ssh`、`~/.aws`、`~/.config/gh`）：改动更小，但清单之外的密钥照样可读，两个适配器仍然不一致。
- 让 MXC 改成"全部可读、列屏蔽清单"，与 CLI 保持一致：MXC 在 Windows 上拒绝 deny 覆盖规则，屏蔽清单也会漏掉没列出的密钥。
- 保持读取规则由各适配器决定，只在文档里说明差异：不用改代码，但 Claude Code 这一半仍保留基础 Spec 接受的风险，也没有任何机制防止两边跑偏。
- 把约定扩展到 `$HOME` 之外，在 Claude Code 上屏蔽 `/` 再放行系统路径：需要按平台列出 shell 用到的每个系统目录，而用户的密钥都在 `$HOME` 之下。
- 用 `GIT_CONFIG_GLOBAL=/dev/null` 代替授予 git 全局配置的读权限：CLI 的环境变量与出沙箱的命令共用，出沙箱的命令会因此丢掉用户的凭据助手；只在 MXC 上这样做，又会让两个运行时再次不一致。

## 验收标准

- AC1 — 在 macOS 上，Claude Code 上沙箱内的 Support Bash 命令读不到 `$HOME` 下 `readablePaths` 之外的文件，可以读取 workspace、Agent 数据目录和 Cherry 日志目录里的文件。 (verification: macOS 原生测试, owner: Claude Code 运行时实施者)
- AC2 — 在 macOS 上，Pi Durable 上沙箱内的 Support Bash 命令执行 AC1 中的读取，结果与 AC1 相同。 (verification: macOS 原生测试, owner: Pi Durable 运行时实施者)
- AC3 — 在 macOS 的两个运行时上，`git --version`、在 workspace 仓库里运行的 `git status`，以及 `$HOME` 内某个可信 `PATH` 项上的二进制，都能在沙箱内运行。 (verification: macOS 原生测试, owner: 沙箱策略实施者)
- AC4 — 适配器没有点名的 `SandboxPolicy` 字段会导致类型检查失败。 (verification: 单元测试, owner: 沙箱策略实施者)
- AC5 — 对共用策略用例表中的每个用例，两个适配器的翻译结果对每条探测路径给出的读、写、网络答案都符合预期。 (verification: 单元测试, owner: 沙箱策略实施者)
- AC6 — overlay 的 `readablePaths` 中，相对路径、`$HOME` 本身或 `$HOME` 的上级目录不会出现在解析后的策略里。 (verification: 单元测试, owner: 沙箱策略实施者)
- AC7 — 经批准、带 `dangerouslyDisableSandbox` 的调用仍能读取 `$HOME` 下 `readablePaths` 之外的文件；没有可用沙箱的连接不带读取规则。 (verification: 单元测试, owner: 沙箱策略实施者)
- AC8 — 在沙箱可用的 Linux CI runner 上，AC1 到 AC3 对两个运行时都成立。 (verification: Linux 原生测试, owner: 沙箱策略实施者)

## 风险

- 读取 `$HOME` 下配置或缓存的命令，在 Claude Code 上也会在沙箱里失败，例如 `gh` 读取它的 token、`npm` 读取 `~/.npm`，或者版本管理器 home 目录下的 shim。在 Claude Code 上使用 Support 的用户升级后会看到更多出沙箱卡片。模型能看到失败，并申请出沙箱。
- CLI 在沙箱内 shell 里运行的部分可能会读取 `$HOME` 下的内容，例如 CLI 配置目录里的 shell 快照。具体需要哪些路径还没有测过；AC3 能发现缺失的授权。
- `allowRead` 优先于 `denyRead` 这一点来自 SDK 的 schema 说明，还没有在原生环境里运行过。Linux 使用 Bubblewrap，实现方式与 Seatbelt 不同。
- git 全局配置在两个运行时上都可读，其中存的凭据可能经命令输出到达模型。Pi Durable Spec 已经接受了这一点；在 Claude Code 上这个文件之前本来就可读。
- `$HOME` 之外的读取在两个运行时之间仍有差异，共用用例表在读取方面只覆盖 `$HOME` 内的探测路径。
- 本层依赖 Pi Durable 层提供的 MXC 适配器和共用的 `trustedSandboxPath`。
