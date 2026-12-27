# Agent Note: Base sandbox policy for Agent shell commands, first applied to Cherry Support

Status: implemented

English | [中文](2026-11-26-builtin-agent-sandbox.zh.md)

## Problem

Cherry Support runs on the Claude Code runtime in `acceptEdits` mode. Its skills submit feedback through `lark-cli` and `gh`, and command detection cannot see what a script or raw API call sends. The `support-bash` rule in `src/main/ai/agents/builtin/builtinAgentGuardRules.ts` therefore asks before every interactive Bash or PowerShell call outside Full Access, including local diagnostics such as reading logs. Users approve many harmless commands to reach the few that leave the machine.

Other Agents will want a sandbox later: the Assistant, user Agents, and possibly Pi runtimes. If each one writes its own complete sandbox configuration, the security invariants get copied into every Agent, and one omission reopens a hole. For example, without strict mode, Full Access silently allows unlisted hosts.

[Preserve root approvals and identify subagent requests](../../archived/bug-fix/2026-11-12-agent-shell-approval-boundary.md) deferred an OS sandbox as a larger boundary change. This Spec takes up that deferral. It defines one base policy that every Agent extends, and enables it for Cherry Support only.

## Decision

Cherry defines its own runtime-neutral `SandboxPolicy` in three parts.

*Base.* It lives in `src/main/ai/toolApproval/`, next to the guard rules and the command policy, because all three define the tool execution boundary. It holds the defaults and invariants shared by every sandboxed Agent:

- Writes go only to the session workspace, the Agent data directory, and the temp directory.
- Network access uses strict mode with an empty allowlist.
- Bash calls covered by the effective sandbox skip the per-call shell approval. Independent tool and command policy checks still apply. Leaving the sandbox requires approval outside Full Access.
- No shell command runs without the sandbox it was given. If the effective configuration cannot be shown to enforce the resolved policy, the turn fails before running a shell command. If the CLI reports the sandbox unavailable at startup, `failIfUnavailable` stops the turn. If the sandbox starts but cannot be applied to a command, that command fails without running.
- Only `darwin` resolves a policy. Every other platform resolves none and keeps its current approval behavior.

*Overlay.* Each Agent declares an overlay. An Agent without an overlay gets no sandbox. An overlay may:

- add allowed domains and writable paths;
- choose a network tier: allowlist only, allowlist plus a Cherry preset list, or all hosts. The all-hosts tier is for user Agents only, and only when the user chooses it explicitly.

The merge unions list fields, and a denied domain stays denied even when an overlay allows it. An overlay cannot:

- turn off strict mode for the list tiers;
- make leaving the sandbox approval-free;
- enable `allowAppleEvents`, Unix socket access, or nested user namespaces;
- make the `$HOME` root or shell startup files writable.

The merge function ignores such fields and keeps the base values.

*Adapter.* An adapter translates the merged policy into runtime parameters. This Spec builds only the Claude Code adapter, in `src/main/ai/runtime/claudeCode/`. `settingsBuilder.ts` passes its result as the SDK `sandbox` option. A Pi or Pi Durable adapter, for example through `@anthropic-ai/sandbox-runtime`, is out of scope.

Built-in overlays live in `src/main/ai/agents/builtin/`, next to `builtinAgentGuardRules.ts`. This Spec ships exactly one: an empty Support overlay, which means Support uses the base as is. The Assistant overlay (preset domains) and user Agent overlays (stored in the Agent configuration, with a UI switch and the three tiers) belong to later Specs.

For Support on macOS, the Claude Code adapter sets the following options in addition to the filesystem policy:

```json
{
  "enabled": true,
  "failIfUnavailable": true,
  "autoAllowBashIfSandboxed": true,
  "allowUnsandboxedCommands": true,
  "network": { "strictAllowlist": true, "allowedDomains": [] }
}
```

Support keeps `settingSources: []` to exclude user and workspace settings. The adapter must account for any other settings the CLI applies, including managed settings, and ensure they cannot widen network or filesystem access or exclude commands from sandboxing. Verification reads the settings the running CLI loaded, through its `get_settings` control request, before every input the connection submits: a new turn or a steer into the running one. The main process cannot resolve them itself, because the CLI child can use another `CLAUDE_CONFIG_DIR` and environment, and some managed tiers, such as the policy cache in its config directory, exist only there. Apart from the flag tier through which Cherry sets the sandbox, a tier with its own `sandbox` block, `permissions.additionalDirectories`, or the `WebFetch(domain:…)` / `Edit(…)` allow rules that feed the sandbox allowlists counts as a change. A tier that declares a `policyHelper` or `policyHelpers` counts as unverifiable, because the helper can rewrite managed settings after the check. Whether the CLI applies a settings change in the middle of a running turn has not been verified; the check runs when input is submitted. Both approval guards use the verified sandbox state of the connection that will execute the call. That state must still hold when the connection is reused. If the runtime cannot verify it, keep the sandbox rollout off and retain the current shell approval behavior. Once the sandbox is enabled, a failed check or an unreported read keeps the input from reaching the CLI, including in Full Access: a new turn fails visibly, and a refused steer is rejected before dispatch, so the host queues it as the next turn, which checks again.

With the sandbox active, a Bash command that needs the network (`gh`, `lark-cli`, `curl`) fails in the sandbox, and the tool result names the denied host. To proceed, the model must request an explicit escape with `dangerouslyDisableSandbox: true`. A base guard requires per-call approval for such requests in interactive turns outside Full Access. The reason tells the user that the command will run outside the sandbox with network access.

A network denial alone does not reliably lead the model to the escape. In the first AC8 run (DeepSeek-V4-Pro, CLI 2.1.311), the model retried with the CLI's `allowed_domains` parameter, which works only in auto mode and which the strict allowlist rejects with a message that points away from the escape. It then switched to MCP web tools. The Claude Code adapter therefore adds guidance to every sandboxed Bash result that reports a network denial. It uses the `additionalContext` of a PostToolUse hook for a zero exit code and of a PostToolUseFailure hook for a non-zero one, which is how the CLI reports them. The guidance names the denied hosts and tells the model four things:

- If a host is needed for the user's request, rerun the same command with `dangerouslyDisableSandbox: true`. Cherry shows the approval card, so the model does not ask in chat first.
- `allowed_domains` cannot widen network access in this session.
- Do not switch to other tools to work around the block.
- If the host is not needed, tell the user instead of escaping.

The CLI rejects an `allowed_domains` call before any hook runs, so the guidance must arrive with the first denial.

`support-bash` continues to deny Bash and PowerShell on headless turns or when no approval responder is available, in every permission mode. In interactive turns it skips per-call approval only for Bash calls covered by the effective sandbox. Without a sandbox, including on Linux and Windows, the existing per-call shell approval applies outside Full Access. Full Access skips interactive shell and escape approvals via `skipInteractiveEffect`. `builtin-destructive` and the JSON command policy stay unchanged.

The network restriction applies to sandboxed Bash. Other tools, including Cherry's MCP web search and fetch, retain their own access and approval policies.

Probe evidence (SDK 0.3.311, native CLI 2.1.311, macOS 26, scripted mock model):

- An `ls`/`uname` command in `acceptEdits` ran without a `canUseTool` call.
- `curl` and Python `urllib` inside the sandbox failed with `<sandbox_violations> deny network-outbound … (host is not on the allow list)` and no prompt.
- A retry with `dangerouslyDisableSandbox: true` reached PreToolUse with the flag in `tool_input`, then arrived at `canUseTool` as an ordinary Bash approval. A PreToolUse `ask` also reached `canUseTool` under `bypassPermissions`.
- Without strict mode, `bypassPermissions` let an unlisted host through silently. With strict mode, the host was denied.
- A write to `$HOME` failed with EPERM. Writes to the cwd, the additional directories, and `$TMPDIR` succeeded.

## Alternatives considered

- A complete sandbox configuration per Agent, with no shared base: the invariants would be copied into every Agent, and a single Agent missing strict mode would silently allow unlisted hosts under Full Access.
- A plugin-style extension framework, or a Pi adapter now: there is no second consumer yet. The base, the merge function, and one adapter are enough until the Assistant or a Pi runtime needs a sandbox.
- Keep asking before every Support Bash call: safe, but the prompts are what users want reduced, and other products use a sandbox precisely to cut them (Cursor reports 40% fewer agent stops).
- Strict allowlist containing the feedback hosts (`github.com`, Feishu) with auto-allow: a script inside the sandbox could submit to those hosts without any approval, which reopens the gap the per-call rule closes. Claude Code's documentation also warns that allowing `github.com` permits exfiltration through domain fronting, and the `lark-cli` host set is unverified.
- Empty, non-strict allowlist with a per-host prompt: under Full Access, unlisted hosts are allowed silently. The `SandboxNetworkAccess` request carries a toolUseID that matches no tool part, so Cherry would need a new approval surface for it.
- `excludedCommands: ["gh *"]` (Claude Code's documented remedy for Go TLS failures): an excluded `gh` runs outside the sandbox through the ordinary tool permission flow. This would defeat the requirement for an explicit escape before a Bash command can run outside the sandbox.
- `enableWeakerNetworkIsolation` so `gh` works inside the sandbox: the explicit escape already serves this use case, and this option widens every sandboxed command's reach to `trustd`.
- `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` for built-in sessions, proposed as an independent first layer in [#25513](https://github.com/CherryHQ/cherry-studio/pull/25513) and closed. The variables it hides carry little: every Cherry-managed model route puts only the internal gateway credential in the CLI environment, which is held in memory, bound to the session and served on `127.0.0.1`, and the external CLI login route puts none. Upstream provider keys live in Cherry's database, which unsandboxed Bash can read anyway. The scrub also removes `CLAUDE_CONFIG_DIR`, which `npx skills` uses to choose its global install directory, so the Assistant's skill installs would land in the user's own `~/.claude`. It strips credential-looking variables from the user's login shell, and on Linux it moves Bash into a separate PID namespace. If a sandboxed Agent later needs these variables hidden, `sandbox.credentials.envVars` deny can remove exactly them.
- Sandbox the Assistant now: it is general-purpose (`npx skills`, package installs, web pages), so the base's empty allowlist breaks it until its overlay adds a preset list.
- Linux and Windows: bubblewrap/socat, or an elevated `claude sandbox install`, are not zero-setup for a desktop user. They keep their current shell approval behavior.
- Rerun a denied command outside the sandbox from the harness after asking the user, as Codex does under its on-failure approval policy and Gemini CLI does with its sandbox expansion dialog: the Claude Code CLI owns the tool loop, so Cherry cannot rerun a call.
- Grant a single host while keeping the command sandboxed, as Zed, VS Code (`requestAllowNetwork`) and the CLI's `allowed_domains` do: the CLI offers this only in auto mode and only without the strict allowlist that Full Access depends on.
- Wrap the whole Claude Code process in a VM or `sandbox-runtime` (as Claude Cowork does): this would also cover hooks and MCP, but it is a much larger change with its own packaging cost.

## Verification

- AC1 — `src/main/ai/agents/builtin/builtinAgentCapabilities.ts`, `src/main/ai/agents/builtin/builtinAgentGuardRules.ts`, `src/main/ai/runtime/claudeCode/settingsBuilder.ts`, and `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts` run sandboxed Support Bash calls without a per-call card in interactive Default/`acceptEdits` modes.
- AC2 — `src/main/ai/runtime/claudeCode/settingsBuilder.ts`, `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`, and `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts` enforce `strictAllowlist: true` with an empty allowlist blocking outbound network access.
- AC3 — `src/main/ai/runtime/claudeCode/guardRules.ts`, `src/main/ai/runtime/claudeCode/__tests__/guardRules.test.ts`, and `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts` require per-call approval with the sandbox-escape reason for `dangerouslyDisableSandbox: true`.
- AC4 — `src/main/ai/toolApproval/sandboxPolicy.ts` and `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts` restrict sandboxed writes to the session workspace, Agent data directory, and temp directory.
- AC5 — `src/main/ai/agents/builtin/builtinAgentGuardRules.ts`, `src/main/ai/runtime/claudeCode/__tests__/guardRules.test.ts`, and `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts` deny headless/no-responder shell calls even in Full Access while keeping sandboxed Bash network-isolated.
- AC6 — `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts` and `src/main/ai/runtime/claudeCode/__tests__/guardRules.test.ts` preserve per-call shell approval when no sandbox is active.
- AC7 — `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts` verifies Agents without a sandbox overlay receive no `sandbox` option.
- AC8 — Shipped in PR #25696 with failure-time escape guidance wired in `src/main/ai/runtime/claudeCode/hooks.ts` and `docs/dev/references/ai/tool-approval.md`.
- AC9 — `src/main/ai/toolApproval/sandboxPolicy.ts` and `src/main/ai/toolApproval/__tests__/sandboxPolicy.test.ts` enforce immutable base invariants against weakening overlays.
- AC10 — `src/main/ai/toolApproval/sandboxPolicy.ts`, `src/main/ai/toolApproval/__tests__/sandboxPolicy.test.ts`, and `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts` verify overlay domain/path merging and deny precedence.
- AC11 — `src/main/ai/runtime/claudeCode/sandboxSettings.ts`, `src/main/ai/runtime/claudeCode/__tests__/sandboxSettings.test.ts`, and `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts` verify `get_settings` tier enforcement and `failIfUnavailable: true` fail-closed behavior.
- AC12 — `src/main/ai/runtime/claudeCode/hooks.ts` and `src/main/ai/runtime/claudeCode/__tests__/sandboxEnforcement.native.test.ts` attach escape guidance only to sandboxed Bash network-denial results.

## Consequences

- Model behavior: the model may retry a denied command unchanged. Cursor reported this failure mode and fixed it by changing tool results and tool descriptions; VS Code and Codex likewise tell the model at failure time how to escalate. The first AC8 run failed this way, and the failure-time guidance addresses it. AC8 must pass with a real model before the sandbox ships. If it fails, keep the sandbox off rather than add retry machinery.
- Sandboxed Bash retains read access to files such as `~/.ssh` and can copy them into the workspace. Bash network access requires an escape. Other tools and model requests are outside this network boundary. Read denial is out of scope.
- In an interactive turn with an available responder, Full Access allows escapes without a card. The headless and no-responder denials and the fail-closed sandbox startup behavior still apply.
- A merge bug would widen a sandbox without any visible sign. AC9 and AC10 test the merge function directly. Later overlays add their own cases there.
- Seatbelt (`sandbox-exec`) is deprecated by Apple, and macOS updates have broken other products' profiles. If the CLI reports the sandbox unavailable, `failIfUnavailable` fails the turn visibly; if a profile stops applying, each sandboxed command fails without running, as it does when the CLI itself runs inside another Seatbelt profile. The darwin native test catches SDK upgrades that change behavior.
- Pi and Pi Durable do not use the Claude Agent SDK, so the sandbox does not cover them. The runtime-neutral policy lets a later Pi adapter reuse the base and overlays. Until one exists, a built-in Agent cannot move to a Pi runtime without losing its sandbox.
