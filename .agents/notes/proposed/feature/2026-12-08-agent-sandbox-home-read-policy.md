# Agent Note: One home-directory read rule for every sandbox adapter

Status: proposed

English | [中文](2026-12-08-agent-sandbox-home-read-policy.zh.md)

## Problem

Cherry Support's shell sandbox now has two adapters that read the same `SandboxPolicy` but enforce opposite read rules.

- The [Claude Code adapter](2026-11-26-builtin-agent-sandbox.md) passes only `filesystem.allowWrite` to the CLI. The CLI's sandbox reads the whole disk, so a contained command can print `~/.ssh`, `~/.aws` or a browser profile without a card, and the output reaches the model. The base Spec accepted this risk and left read limits out of scope.
- The [Pi Durable adapter](2026-12-01-pi-durable-agent-sandbox.md) builds MXC read grants in its own code. Reads are denied unless granted.

`SandboxPolicy` has no read field, so each adapter decides reads by itself. The same Agent gets different guarantees depending on the runtime its user picked, and nothing stops the next policy field from reaching one adapter and not the other.

## Proposal

*Policy.* `SandboxPolicy` gains `readablePaths`. Resolution computes it once per connection, with the same function on both runtimes, from:

- every writable path: the workspace, the Agent data directory, the connection's temp directory and the overlay's writable paths;
- Cherry's log directory;
- every trusted `PATH` entry (the session `PATH` after `trustedSandboxPath`);
- git's global configuration files: `~/.gitconfig` and `config`, `ignore` and `attributes` under `~/.config/git`, because git treats an unreadable global config as fatal;
- the overlay's new `readablePaths` field. An entry that is relative, names `$HOME` or names an ancestor of `$HOME` is dropped, as `writablePaths` entries already are.

The shared contract covers the home directory: on every adapter, a contained command cannot read anything under `$HOME` that is not in `readablePaths` or under one of its entries. Outside `$HOME` the adapters keep their own models. The CLI's sandbox keeps reading everything there; MXC keeps its system baseline plus the grants above.

*Adapter-internal reads.* An adapter may grant extra reads its backend needs to run, listed next to the adapter with the reason. The MXC adapter already grants the macOS developer directory that `xcode-select -p` selects. The Claude Code adapter adds the shell snapshot directory under the CLI's config directory if the CLI sources it inside the sandboxed shell. Cherry sets `CLAUDE_CONFIG_DIR` under its user data directory, which is inside `$HOME` on macOS.

*Adapters.* The Claude Code adapter adds `filesystem.denyRead: [$HOME]` and `filesystem.allowRead` with the `readablePaths` entries inside `$HOME` and its internal reads. The SDK describes `allowRead` as paths re-allowed within `denyRead` regions that take precedence over `denyRead`. The MXC adapter builds its read grants from `readablePaths` plus its internal reads instead of its own list. Write and network translation stay as they are.

*Keeping adapters in step.*

- Each adapter destructures every `SandboxPolicy` field and asserts that nothing is left (`rest satisfies Record<string, never>`). A new policy field fails type checking in every adapter that does not name it.
- One shared table of policy cases lists, for each probe path, whether it is readable, whether it is writable and whether the network is allowed. Each adapter's translation, normalized to those three answers, must match every row.
- One shared native scenario list runs against each available backend: read a file under `$HOME` outside the grants, read a workspace file, write to `$HOME`, reach a network host, and run `git --version`, `git status` in a workspace repository and a binary on a trusted `PATH` entry inside `$HOME`.

*Settings verification.* `assertSandboxSettingsUnchanged` already treats a `sandbox` key in any settings tier other than the flag tier as a change, so a tier that rewrites `denyRead` or `allowRead` stops the turn with no new check.

*Escape and availability.* Escaped calls keep running on the host with full reads after approval. A connection without a working sandbox carries no read rules and keeps per-call approval.

## Alternatives considered

- Replace the CLI's built-in Bash with a Cherry MCP `bash` tool that runs on MXC, so both runtimes share one backend: Cherry would maintain a shell tool (background tasks, working-directory tracking, streaming output, timeouts) that the CLI already provides, and how models behave with a Bash that is not built in is unproven.
- Deny only known secret directories (`~/.ssh`, `~/.aws`, `~/.config/gh`) on Claude Code: smaller, but a secret outside the list stays readable, and the two adapters still differ.
- Make MXC read everything but a deny list, to match the CLI: MXC rejects deny overrides on Windows, and a deny list misses secrets it does not name.
- Keep reads adapter-specific and document the difference: no work, but the Claude Code half keeps the risk the base Spec accepted, and nothing guards against drift.
- Extend the contract outside `$HOME` by denying `/` and re-allowing system paths on Claude Code: needs a per-platform list of every system directory a shell uses, while user secrets live under `$HOME`.
- Set `GIT_CONFIG_GLOBAL=/dev/null` instead of granting git's global config: the CLI's environment is shared with escaped commands, which would then lose the user's credential helper; doing it on MXC alone would make the runtimes differ again.

## Acceptance criteria

- AC1 — On macOS, a contained Support Bash command on Claude Code cannot read a file under `$HOME` outside `readablePaths`, and can read files in the workspace, the Agent data directory and Cherry's log directory. (verification: macOS native test, owner: Claude Code runtime implementer)
- AC2 — On macOS, the reads in AC1 give the same results for a contained Support Bash command on Pi Durable. (verification: macOS native test, owner: Pi Durable runtime implementer)
- AC3 — On both runtimes on macOS, `git --version`, `git status` in a workspace repository, and a binary on a trusted `PATH` entry inside `$HOME` run in the sandbox. (verification: macOS native test, owner: sandbox policy implementer)
- AC4 — A `SandboxPolicy` field that an adapter does not name fails type checking. (verification: unit, owner: sandbox policy implementer)
- AC5 — For every case in the shared policy table, both adapters' translations give the expected read, write and network answer for each probe path. (verification: unit, owner: sandbox policy implementer)
- AC6 — An overlay `readablePaths` entry that is relative, names `$HOME` or names an ancestor of `$HOME` is absent from the resolved policy. (verification: unit, owner: sandbox policy implementer)
- AC7 — An approved call with `dangerouslyDisableSandbox` still reads files under `$HOME` outside `readablePaths`, and a connection without a working sandbox carries no read rules. (verification: unit, owner: sandbox policy implementer)
- AC8 — On a Linux CI runner where the sandbox is available, AC1 to AC3 hold for both runtimes. (verification: Linux native test, owner: sandbox policy implementer)

## Risks

- Commands that read configuration or caches under `$HOME` now fail inside the sandbox on Claude Code as well, for example `gh` reading its token, `npm` reading `~/.npm`, or shims under a version manager's home directory. Users of Support on Claude Code see more escape cards after upgrading. The model sees the failure and asks to escape.
- Parts of the CLI that run inside the sandboxed shell may read under `$HOME`, such as the shell snapshot in the CLI's config directory. Which paths they need is not yet measured; AC3 catches a missing grant.
- The precedence of `allowRead` over `denyRead` comes from the SDK's schema description and has not been run natively. Linux uses Bubblewrap, whose implementation differs from Seatbelt's.
- Git's global configuration is readable on both runtimes; credentials stored in it can reach the model through command output. The Pi Durable Spec already accepts this; on Claude Code the file was readable before.
- Reads outside `$HOME` still differ between the runtimes, and the shared table covers only probe paths inside `$HOME` for reads.
- This layer depends on the Pi Durable layer for the MXC adapter and the shared `trustedSandboxPath`.
