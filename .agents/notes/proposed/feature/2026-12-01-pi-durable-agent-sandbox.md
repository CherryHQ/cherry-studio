# Agent Note: Sandbox Cherry Support's Bash on Pi Durable through the MXC backend

Status: proposed

English | [中文](2026-12-01-pi-durable-agent-sandbox.zh.md)

## Problem

Cherry Support can run on the `claude-code` or the `pi-durable` runtime. The [base sandbox policy](2026-11-26-builtin-agent-sandbox.md) and its [platform availability rules](2026-11-28-agent-sandbox-platform-availability.md) reach only the Claude Code adapter, which hands the policy to the Claude Code CLI's own sandbox. On Pi Durable, Support asks for every Bash call outside Full Access: the shared approval decision gates every `bash` call in `default` and `acceptEdits`, and nothing tells it that a command is contained.

Pi Durable has no sandbox of its own. Its `bash` tool runs each command through the session's `ExecutionEnv`, a `NodeExecutionEnv` that spawns the shell on the host. The tool's `prepare` hook can change the command, working directory and environment, but not where the command runs.

Cherry already ships a process sandbox: `@cherrystudio/sandbox` ([#21006](https://github.com/CherryHQ/cherry-studio/pull/21006)) drives Microsoft's MXC SDK, which uses Seatbelt on macOS, Bubblewrap on Linux and ProcessContainer on Windows. Today only the sandbox diagnostics dialog uses it. Its rules differ from the Claude Code CLI's sandbox in three ways that shape this Spec:

- Reads are denied unless granted. Only the executable, the granted paths and the backend's system baseline are readable.
- Networking is `deny` on every platform. The `proxy` mode with host/port grants exists only on macOS, and a refused destination is not reported to the host.
- The host environment is not inherited. The caller passes every variable explicitly.

## Proposal

The scope is Support on Pi Durable. Other Agents keep their current behavior until one declares a sandbox overlay.

*Availability.* When a Pi Durable connection is built for an Agent that declares a sandbox overlay, Cherry probes the MXC backend with the command spec it would use for that session. The sandbox counts as available only when the probe returns `ready`. `unavailable`, `setup-required` and a probe that throws count as unavailable, and `resolveSandboxPolicy` receives that answer as it does for Claude Code. Cherry never runs the Windows host preparation, which needs an administrator. An unavailable sandbox is logged with its reason and the session keeps per-call approval. Native Windows is treated as unavailable without probing, as on Claude Code: Git Bash inside ProcessContainer is unverified, and MXC rejects deny overrides there. WSL2 follows the Linux rules.

*Execution.* On a sandboxed connection, Cherry wraps Pi Durable's `bash` tool. A call without `dangerouslyDisableSandbox` runs with an `ExecutionEnv` whose `exec` starts one MXC instance per command and whose file methods delegate to the session's `NodeExecutionEnv`, so the `read`, `edit` and `write` tools keep their own approval rules. The instance runs the session's bash with `-c` and the command in the session workspace, with `network: deny` and no RPC channel. stdout and stderr stream to the tool's output as they arrive; the exit code comes from the instance's completion. The tool timeout becomes the instance lifetime, and an aborted call stops the instance. Past the `bash` tool's retention limit, the complete output also goes to a host temporary file outside the grants, and the result names it as the host environment does. A command whose output passes the instance's byte limit is stopped, and the result says so.

*Filesystem grants.* Writes are granted to the base policy's writable paths: the workspace, the Agent data directory, a temporary directory owned by the connection, and the overlay's writable paths. Reads are granted to Cherry's log directory, the shell executable, every directory on the trusted `PATH`, on macOS the developer tools `xcode-select -p` selects (`/usr/bin/git` and similar tools are stubs that load them), and git's global config files (`~/.gitconfig` and `config`, `ignore` and `attributes` under `~/.config/git`), because git treats an unreadable global config as fatal. MXC keeps a path granted both ways read-only, so writable paths are granted once, as writes, which also lets the command read them. The trusted `PATH` is the session's `PATH` after `trustedSandboxPath` drops empty and relative entries and entries inside a writable path, whether spelled inside it or resolving into it through a link, so a binary the session planted cannot be granted or run. The rest of the user's home directory stays unreadable. A command that needs credentials or configuration outside these grants, such as `gh` reading its token, fails inside the sandbox and needs the escape.

*Environment.* A contained call runs without a card and its output reaches the model, so it receives only allowlisted variables from the session's shell environment: `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LANGUAGE`, `LC_*`, `TERM`, `TZ` and `COLORTERM`. `PATH` is the trusted `PATH`, and `TMPDIR`, `TMP` and `TEMP` point at the connection's temporary directory. A command that needs another variable, such as a token, needs the escape, which runs with the full environment.

*Escape.* On a sandboxed connection, the wrapped `bash` tool gains an optional boolean `dangerouslyDisableSandbox`. A call that sets it to anything other than `false` runs through the unwrapped tool on the host, and the approval facts mark it an escape. The existing `sandbox-escape` rule then asks with the reason that the command leaves the sandbox; Full Access skips the card as the base policy states. The tool description says that commands run without network access and outside most of the home directory, and that a command needing either should be run again with `dangerouslyDisableSandbox: true`, which asks the user. Because the MXC backend does not report a refused host, this guidance is always present instead of being added after a denial.

*Approval.* `readPiApprovalFacts` passes the connection's sandboxed state to the shared guard table, so `support-bash`, `support-sandboxed-bash-headless` and `sandbox-escape` behave as they do on Claude Code. A sandboxed `bash` call without the escape is auto-approved in `default` and `acceptEdits`. Plan mode keeps its current behavior for every shell call, and headless or responder-less turns still deny sandboxed Bash. PowerShell keeps per-call approval.

*Settings verification.* Pi Durable loads no settings tier that can change the sandbox: Cherry builds the spec for every call. There is no counterpart to the Claude Code `get_settings` check.

## Alternatives considered

- `@anthropic-ai/sandbox-runtime`: the package the Claude Code CLI uses. It would add a second sandbox backend next to #21006 with different platform coverage and a separate policy format.
- Rewrite the command in `prepare` to start `sandbox-exec` or `bwrap`: it duplicates per-platform profiles that MXC already maintains, and it has no Windows path.
- Run the whole `ExecutionEnv` in the sandbox: file tools already have allowed-root approval, and one MXC instance per file read would slow every tool call.
- Grant reads to the whole disk and deny sensitive directories, as the Claude Code sandbox does: MXC on Windows rejects deny overrides, so the two platforms would behave differently, and a deny list misses secrets it does not name.
- A separate unsandboxed tool such as `bash_unsandboxed`: the model would choose between two shell tools, and the escape rule would need a second tool name.
- Ask the sandbox package to report refused hosts and add guidance only after a denial, as on Claude Code: it covers only macOS proxy mode and clients that honor proxy variables, and needs a package change first.

## Acceptance criteria

- AC1 — On macOS, a Support session on Pi Durable in `default` and `acceptEdits` runs a Bash command without a card. The command can write to the workspace, the Agent data directory and the connection's temporary directory, cannot write elsewhere under `$HOME`, cannot read a file under `$HOME` outside the grants, and reaches neither `example.com` nor a loopback server. `git --version` and a binary on a trusted `PATH` entry run. (verification: unit + macOS native test, owner: Pi Durable runtime implementer)
- AC2 — A Bash call with `dangerouslyDisableSandbox` set asks with the `sandbox-escape` reason. When approved it runs on the host and reaches a loopback server; when denied it does not run. Under Full Access it runs without a card. (verification: unit + macOS native test, owner: Pi Durable runtime implementer)
- AC3 — When the MXC probe returns `unavailable` or `setup-required`, or throws, the connection is not sandboxed: the `bash` tool has no `dangerouslyDisableSandbox` parameter and no sandbox guidance, every Support Bash call asks outside Full Access, and the reason is logged. (verification: unit, owner: Pi Durable runtime implementer)
- AC4 — In plan mode, and on headless or responder-less turns, a sandboxed Bash call is handled as it is on main before this change, apart from the escape rule. (verification: unit, owner: Pi Durable runtime implementer)
- AC5 — A command that outlives its timeout ends with a timeout error and its instance stopped; an aborted call stops its instance; output reaches the tool before the command exits. (verification: unit + macOS native test, owner: Pi Durable runtime implementer)
- AC6 — A binary planted in the workspace under the name of a command on `PATH`, or on an empty or relative `PATH` entry, is neither granted nor run by a sandboxed call. (verification: unit + macOS native test, owner: Pi Durable runtime implementer)
- AC7 — On a Linux CI runner with Bubblewrap available, AC1 holds; without it, AC3 holds. (verification: Linux native test, owner: Pi Durable runtime implementer)
- AC8 — On native Windows, a Support session on Pi Durable is not sandboxed and the probe does not run. Assistant, Doctor and user Agents on Pi Durable, and PowerShell calls keep their current approval behavior. (verification: unit, owner: Pi Durable runtime implementer)
- AC9 — In a real Support session on Pi Durable with a model, a request that needs GitHub leads the model to retry the networked command with `dangerouslyDisableSandbox: true` after the sandboxed attempt fails, without other workarounds. (verification: Electron manual run, owner: Pi Durable runtime implementer)

## Risks

- Minimal read grants break commands that read configuration under `$HOME`, such as `~/.gitconfig`, or that resolve a binary through a shim into an ungranted directory, such as a version manager's install tree. The model sees the failure and can ask to escape; AC1 and AC9 measure how often that happens for Support's commands.
- Each command starts a new MXC instance. The startup cost is unmeasured for this path and adds to every Bash call.
- MXC reports the process tree as `unverified` after a stop: a detached descendant can outlive its command. On macOS, grants are path-based, so an existing hard link inside a grant can reach an outside file, and writable directories allow Unix sockets. That breaks the base policy's Unix-socket invariant for this backend on macOS; it is accepted because the default writable paths hold no host service socket.
- Git's global config files are readable inside the sandbox, so a credential stored in them can reach the model through a command's output, which network denial does not stop.
- The implementation depends on the overlay and availability input from the Claude Code layers of this stack and moves `trustedSandboxPath` from the Claude Code adapter to shared sandbox code.
- Windows users of Support on Pi Durable see no change until a later Spec verifies Git Bash inside ProcessContainer.
