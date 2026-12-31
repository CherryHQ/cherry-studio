# Agent Note: One home-directory read rule for every sandbox adapter

Status: implemented

English | [中文](2026-12-08-agent-sandbox-home-read-policy.zh.md)

## Problem

Cherry Support's shell sandbox now has two adapters that read the same `SandboxPolicy` but enforce opposite read rules.

- The [Claude Code adapter](2026-11-26-builtin-agent-sandbox.md) passes only `filesystem.allowWrite` to the CLI. The CLI's sandbox reads the whole disk, so a contained command can print `~/.ssh`, `~/.aws` or a browser profile without a card, and the output reaches the model. The base Spec accepted this risk and left read limits out of scope.
- The [Pi Durable adapter](2026-12-01-pi-durable-agent-sandbox.md) builds MXC read grants in its own code. Reads are denied unless granted.

`SandboxPolicy` has no read field, so each adapter decides reads by itself. The same Agent gets different guarantees depending on the runtime its user picked, and nothing stops the next policy field from reaching one adapter and not the other.

## Decision

*Policy.* `SandboxPolicy` gains `readablePaths`. Resolution computes it once per connection, with the same function on both runtimes, from:

- every writable path: the workspace, the Agent data directory, the connection's temp directory and the overlay's writable paths;
- Cherry's log directory;
- every trusted `PATH` entry (the session `PATH` after `trustedSandboxPath`), except an entry that names `/`, `$HOME` or an ancestor of `$HOME`. Such an entry stays in the `PATH` a contained command searches, but it never becomes a read grant, so a login `PATH` that lists the home directory cannot open it;
- git's global configuration files: `~/.gitconfig` and `config`, `ignore` and `attributes` under `~/.config/git`, because git treats an unreadable global config as fatal. A file those configs pull in through `include.path` or `includeIf` is not granted: git then fails inside the sandbox, and the user either declares the file in the overlay's `readablePaths` or approves the escape;
- the overlay's new `readablePaths` field. An entry that is relative, names `$HOME` or names an ancestor of `$HOME` is dropped, as `writablePaths` entries already are.

The shared contract covers the home directory: on every adapter, a contained command cannot read anything under `$HOME` that is not in `readablePaths` or under one of its entries. Outside `$HOME` the adapters keep their own models. The CLI's sandbox keeps reading everything there; MXC keeps its system baseline plus the grants above.

*Adapter-internal reads.* An adapter may grant extra reads its backend needs to run, listed next to the adapter with the reason. The MXC adapter grants the macOS developer directory that `xcode-select -p` selects, which lies outside `$HOME`. The Claude Code adapter grants none: its shell runs with `CLAUDE_CONFIG_DIR` inside the denied home directory. An adapter-internal read inside `$HOME` would widen the home contract, so it must enter `readablePaths` instead.

*Adapters.* The Claude Code adapter adds `filesystem.denyRead: [$HOME]` and `filesystem.allowRead` with the `readablePaths` entries inside `$HOME`. The SDK describes `allowRead` as paths re-allowed within `denyRead` regions that take precedence over `denyRead`. The MXC adapter builds its read grants from `readablePaths` plus its internal reads instead of its own list. MXC makes a path granted both ways read-only, so the workspace, the Agent data directory, the temp directory and the overlay's writable paths stay write grants only, and the adapter drops every read entry inside a write grant; a write grant also lets MXC read the path. Write and network translation otherwise stay as they are.

*Keeping adapters in step.*

- Each adapter destructures every `SandboxPolicy` field and asserts that nothing is left (`rest satisfies Record<string, never>`). A new policy field fails type checking in every adapter that does not name it.
- One shared table of policy cases lists, for each probe path, whether it is readable, whether it is writable and whether the network is allowed. Each adapter's translation, normalized to those three answers, must match every row. The probes include files in the workspace, the Agent data directory and the temp directory, which must stay readable and writable.
- One shared native scenario list runs against each available backend: read a file under `$HOME` outside the grants, read a workspace file, write to `$HOME`, reach a network host, and run `git --version`, `git status` in a workspace repository and a binary on a trusted `PATH` entry inside `$HOME`.

*Settings verification.* `assertSandboxSettingsUnchanged` already treats a `sandbox` key in any settings tier other than the flag tier as a change, so a tier that rewrites `denyRead` or `allowRead` stops the turn with no new check.

*Environment.* A contained command inherits only `PATH` and the variables the shared `isSandboxSafeEnvKey` allows: the user's name, home directory, shell, locale and terminal. On Pi Durable the MXC instance gets only those. On Claude Code the CLI process needs the provider key and the login shell's environment, so once the final environment is built, the adapter lists every other variable in it under `sandbox.credentials.envVars` with mode `deny`, which unsets them for sandboxed commands. The variables the CLI sets for its own sandbox proxy are not affected.

*Guidance.* The CLI reports a blocked file read or write only through the command's own error, such as `Operation not permitted`, with no `<sandbox_violations>` entry for the network hook to read. The Claude Code adapter therefore ends a sandboxed session's system prompt with the network, write and read limits and the escape, as the Pi Durable adapter does in its `bash` tool description.

*Escape and availability.* Escaped calls keep running on the host with full reads and the full environment after approval. A connection without a working sandbox carries no read rules and keeps per-call approval.

## Alternatives considered

- Replace the CLI's built-in Bash with a Cherry MCP `bash` tool that runs on MXC, so both runtimes share one backend: Cherry would maintain a shell tool (background tasks, working-directory tracking, streaming output, timeouts) that the CLI already provides, and how models behave with a Bash that is not built in is unproven.
- Deny only known secret directories (`~/.ssh`, `~/.aws`, `~/.config/gh`) on Claude Code: smaller, but a secret outside the list stays readable, and the two adapters still differ.
- Make MXC read everything but a deny list, to match the CLI: MXC rejects deny overrides on Windows, and a deny list misses secrets it does not name.
- Keep reads adapter-specific and document the difference: no work, but the Claude Code half keeps the risk the base Spec accepted, and nothing guards against drift.
- Extend the contract outside `$HOME` by denying `/` and re-allowing system paths on Claude Code: needs a per-platform list of every system directory a shell uses, while user secrets live under `$HOME`.
- Set `GIT_CONFIG_GLOBAL=/dev/null` instead of granting git's global config: the CLI's environment is shared with escaped commands, which would then lose the user's credential helper; doing it on MXC alone would make the runtimes differ again.

## Consequences

- Commands that read configuration or caches under `$HOME` now fail inside the sandbox on Claude Code as well, for example `gh` reading its token, `npm` reading `~/.npm`, or shims under a version manager's home directory. Users of Support on Claude Code see more escape cards after upgrading. The model learns the limits and the escape from the system prompt, because the failure itself does not name the sandbox.
- Parts of the CLI that run inside the sandboxed shell may read under `$HOME`, such as the shell snapshot in the CLI's config directory. On macOS, with the CLI bundled in Agent SDK 0.3.311, the shell runs without any such grant; a later CLI that needs one fails AC3.
- The precedence of `allowRead` over `denyRead` comes from the SDK's schema description and has not been run natively. Linux uses Bubblewrap, whose implementation differs from Seatbelt's.
- Git's global configuration is readable on both runtimes; credentials stored in it can reach the model through command output. The Pi Durable Spec already accepts this; on Claude Code the file was readable before.
- Reads outside `$HOME` still differ between the runtimes, and the shared table covers only probe paths inside `$HOME` for reads.
- This layer depends on the Pi Durable layer for the MXC adapter and the shared `trustedSandboxPath`.

## Verification

- AC1 — `src/main/ai/runtime/claudeCode/sandboxSettings.ts` and `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts` verify that sandboxed Claude Code Bash blocks reads under `$HOME` outside `readablePaths` while allowing workspace, Agent data, and Cherry log directories.
- AC2 — `src/main/ai/runtime/piDurable/durableSandbox.ts` and `src/main/ai/runtime/piDurable/durableSandbox.native.test.ts` verify the identical `$HOME` read boundary on Pi Durable MXC.
- AC3 — `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts` and `src/main/ai/runtime/piDurable/durableSandbox.native.test.ts` verify `git --version`, `git status` in a workspace repository, and trusted `PATH` binaries under `$HOME` inside both sandboxes.
- AC4 — `src/main/ai/toolApproval/sandboxPolicy.ts`, `src/main/ai/runtime/claudeCode/sandboxSettings.ts`, and `src/main/ai/runtime/piDurable/durableSandbox.ts` enforce exhaustive `SandboxPolicy` destructuring (`rest satisfies Record<string, never>`).
- AC5 — `src/main/ai/toolApproval/__tests__/sandboxAdapters.test.ts` validates both adapters against the shared read/write/network policy table.
- AC6 — `src/main/ai/toolApproval/sandboxPolicy.ts` and `src/main/ai/toolApproval/__tests__/sandboxPolicy.test.ts` reject relative paths, `/`, `$HOME`, and `$HOME` ancestors from overlay `readablePaths` and trusted `PATH` grants.
- AC7 — `src/main/ai/runtime/claudeCode/sandboxSettings.ts`, `src/main/ai/runtime/claudeCode/__tests__/sandboxSettings.test.ts`, `src/main/ai/runtime/piDurable/durableSandbox.ts`, and `src/main/ai/toolApproval/__tests__/sandboxAdapters.test.ts` preserve full reads on approved `dangerouslyDisableSandbox` escapes and omit read rules when no sandbox is active.
- AC8 — `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts` and `src/main/ai/runtime/piDurable/durableSandbox.native.test.ts` run the shared native read/write/network/git scenarios on Linux as well as macOS.
- AC9 — `src/main/ai/toolApproval/sandboxPolicy.ts`, `src/main/ai/runtime/claudeCode/sandboxSettings.ts`, `src/main/ai/runtime/claudeCode/__tests__/sandboxSettings.test.ts`, `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts`, `src/main/ai/runtime/piDurable/durableSandbox.ts`, and `src/main/ai/runtime/piDurable/durableDesktop.test.ts` strip provider keys and login-shell tokens from sandboxed commands while preserving them on approved Claude Code escapes.
- AC10 — `src/main/ai/runtime/claudeCode/settingsBuilder.ts`, `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`, `src/main/ai/runtime/claudeCode/agentSessionWarmup.ts`, and `src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts` append sandbox limit and escape guidance only when a Claude Code session runs with an active sandbox.
