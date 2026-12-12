import { type CommandHeredoc, parseCommandSyntax } from './commandParser'
import { interpretCommand, resolveCommandStdin, resolveCommandWords } from './commandSemantics'

export interface ShellCommand {
  /** Basename without `.exe`, lowercased (`C:\Tools\sc.exe` → `sc`). */
  command: string
  /** Arguments after the command word; redirection targets are excluded. */
  args: string[]
  /** Parsed argument values (`undefined` for dynamic expansions such as `"$@"`). */
  argValues?: readonly (string | undefined)[]
  /** Standard-input strings from here-string (`<<<`) redirections resolved onto fd 0. */
  stdin?: string[]
  /** Command substitutions found inside the command's words. */
  substitutions: string[]
}

export interface ShellPipeline {
  commands: ShellCommand[]
}

export interface ShellHeredoc {
  consumer?: ShellCommand
  delimiter: string
  body: string
  stripTabs: boolean
  /** A quoted delimiter (`<<'EOF'`) suppresses expansions; an unquoted one still evaluates them. */
  quoted: boolean
  /** The physical line that carried the `<<` operator. */
  line: string
}

export interface ParsedShellCommand {
  pipelines: ShellPipeline[]
  heredocs: ShellHeredoc[]
}

export function resolveCommand(
  words: readonly string[],
  powershell = false
): { command: string; args: string[] } | undefined {
  const resolved = resolveCommandWords(words, true, powershell)
  return resolved ? { command: resolved.command, args: resolved.args } : undefined
}

/** `powershell` resolves PowerShell-only aliases (`ri`, `clc`) for code a PowerShell host runs. */
export function parseShellCommand(command: string, powershell = false): ParsedShellCommand {
  const parsed = parseCommandSyntax(command, 'bash')
  const pipelines = new Map<string, ShellCommand[]>()
  const heredocConsumers = new Map<CommandHeredoc, ShellCommand>()
  for (const node of parsed.commands) {
    const resolvedStdin = resolveCommandStdin(parsed, node)
    const stdin = resolvedStdin.inlineSources.flatMap((entry) =>
      entry.kind === 'herestring' && entry.redirect.target
        ? [entry.redirect.target.value ?? entry.redirect.target.raw]
        : []
    )
    const resolved = resolveCommand(
      node.words.map((word) => word.value ?? word.raw),
      powershell
    )
    if (!resolved) continue
    const interpreted = interpretCommand(node)
    const argValues =
      interpreted && interpreted.executable === resolved.command && interpreted.args.length === resolved.args.length
        ? interpreted.args.map(({ value }) => value)
        : undefined
    const shellCommand: ShellCommand = {
      ...resolved,
      ...(argValues ? { argValues } : {}),
      ...(stdin.length ? { stdin } : {}),
      substitutions: node.substitutions
    }
    const commands = pipelines.get(node.pipeline) ?? []
    commands.push(shellCommand)
    pipelines.set(node.pipeline, commands)
    for (const entry of resolvedStdin.inlineSources) {
      if (entry.kind === 'heredoc') {
        heredocConsumers.set(entry.heredoc, shellCommand)
      }
    }
  }
  return {
    pipelines: [...pipelines.values()].map((commands) => ({ commands })),
    heredocs: parsed.heredocs.map((heredoc) => {
      const consumer = heredocConsumers.get(heredoc)
      return {
        ...heredoc,
        ...(consumer ? { consumer } : {})
      }
    })
  }
}
