# Agent Note: Match dependency-install and mise guards on executed commands

Status: implemented

English | [中文](2026-12-07-dependency-guard-command-parser.zh.md)

## Problem

`dependencyGuard.ts` has two detectors. `detectGlobalInstall` makes a global or shared package install need approval outside Full Access. `detectMiseMutation` blocks direct changes to Cherry's managed mise state in every permission mode. Both split the raw command on `&&`, `||`, `;`, `|` and newlines, then ran regular expressions over each piece of text. Text therefore counted as execution:

- `git commit -m "docs: explain mise use for tools"` and `grep -rn "mise install" docs` were denied in every mode.
- `echo "run npm i -g pnpm first"`, a heredoc that writes a README containing `brew install jq`, and `rg "cargo install"` required install approval.

The text model also missed real installs: `npm install --location=global`, a quoted `"-g"`, and `pip3.12 install --user`.

## Decision

Both detectors take the shell dialect and match on the commands that `resolveInvocationCommands` from the command policy module reports as executed. Each rule reads the parsed executable, its subcommands and its normalized options. Wrappers such as `sudo`, `env` and `timeout` are resolved; combined short flags such as `-gD` are split; nested `bash -c` and shell heredocs are analyzed; quoted arguments, comments and heredocs written to files are never executed commands.

The rule set and its user-visible reasons are unchanged. Detection now also covers npm `--location=global`, versioned `pip` executables, `python -m pip`, `apt-get -y install`, and `cargo +toolchain install`. Claude Code's guard table passes each shell tool's own dialect. Pi Durable passes `powershell` for its PowerShell tool and `bash` otherwise. The Claude Code permission callback keeps its Bash-only check because the guard table already enforces PowerShell installs.

If the parser cannot load, both detectors report nothing. Command policy denies every call in that state, so no install or mise mutation runs undetected.

## Alternatives considered

- Tightening the regular expressions: quoted text, heredocs and comments have no regular boundary. The [built-in delete guard](2026-11-05-builtin-delete-guard-command-parsing.md) rejected the same approach for the same false positives.
- Expressing both detectors as rules in `command-policy.json`: policy `ask` applies only in `auto`, while install approval holds in every mode except Full Access and mise mutation is denied in all of them. The [command approval policy](../architecture/2026-11-13-command-approval-policy.md) keeps these as separate guards.
- Falling back to the text match when analysis is incomplete: it would reintroduce the false denials. The guards stay best-effort and non-adversarial.

## Consequences

- Both detectors are asynchronous; callers await them.
- A mutation hidden in a script file, an alias or a constructed executable is still not detected. Command policy treats unresolved commands separately.
- Options placed before a subcommand on unknown executables (for example `mise -C dir use`) are read as positional words, which matches the previous adjacency-based regexes.

## Verification

- Regression — `pnpm exec vitest run src/main/ai/toolApproval/__tests__/dependencyGuard.test.ts` (95 tests): the original detection matrix still holds; commit messages, `grep`, `echo`, `rg` and file-writing heredocs are ignored; `--location=global`, quoted `-g`, `-gD`, `pip3.12`, `python3 -m pip`, `apt-get -y`, `cargo +nightly`, `bash -c` and shell heredocs are detected; PowerShell uses its own grammar.
- Regression — a probe of the previous implementation reproduced each false positive and false negative listed in Problem.
- Regression — `guardRules`, `settingsBuilder`, `piApprovalFacts`, `PiDurableRuntimeConnection.native`, `DurableBackend.retired` and `policyEvaluator` suites pass (7 files, 835 tests).
