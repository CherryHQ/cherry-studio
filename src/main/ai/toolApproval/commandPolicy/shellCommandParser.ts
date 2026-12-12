import { parseCommandSyntax } from './commandParser'
import {
  findHeredocConsumer,
  interpretCommand,
  redirectionTargetsCommand,
  resolveCommandWords
} from './commandSemantics'

export interface ShellCommand {
  /** Basename without `.exe`, lowercased (`C:\Tools\sc.exe` → `sc`). */
  command: string
  /** Arguments after the command word; redirection targets are excluded. */
  args: string[]
  /** Parsed argument values (`undefined` for dynamic expansions such as `"$@"`). */
  argValues?: readonly (string | undefined)[]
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
  for (const node of parsed.commands) {
    const stdin = parsed.redirections
      .filter((redirect) => redirect.operator === '<<<' && redirectionTargetsCommand(parsed, redirect, node))
      .flatMap((redirect) => (redirect.target ? [redirect.target.value ?? redirect.target.raw] : []))
    const resolved = resolveCommand([...node.words.map((word) => word.value ?? word.raw), ...stdin], powershell)
    if (!resolved) continue
    const interpreted = interpretCommand(node)
    const argValues =
      interpreted &&
      interpreted.executable === resolved.command &&
      interpreted.args.length + stdin.length === resolved.args.length
        ? [...interpreted.args.map(({ value }) => value), ...stdin]
        : undefined
    const commands = pipelines.get(node.pipeline) ?? []
    commands.push({ ...resolved, ...(argValues ? { argValues } : {}), substitutions: node.substitutions })
    pipelines.set(node.pipeline, commands)
  }
  return {
    pipelines: [...pipelines.values()].map((commands) => ({ commands })),
    heredocs: parsed.heredocs.map((heredoc) => {
      const resolved = findHeredocConsumer(parsed, heredoc)
      return {
        ...heredoc,
        ...(resolved
          ? {
              consumer: {
                command: resolved.executable,
                args: resolved.args.map(({ value, raw }) => value ?? raw),
                argValues: resolved.args.map(({ value }) => value),
                substitutions: []
              }
            }
          : {})
      }
    })
  }
}
