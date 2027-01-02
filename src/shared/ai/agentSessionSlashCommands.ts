import type { RuntimeCommand } from '@cherrystudio/agent-runtime'

export type AgentSessionSlashCommand = RuntimeCommand & { source?: 'offline' }

export interface AgentCommandIntent {
  name: string
  textName: string
  generation?: string
}

export const AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY = (sessionId: string) =>
  `agent.session.slash_commands.${sessionId}` as const

export function parseAgentSlashCommand(text: string) {
  const match = /^\/(\S+)(?:\s+([\s\S]+))?$/.exec(text.trim())
  return match && { name: match[1], args: match[2]?.trim() ?? '' }
}

export function findAgentSlashCommand<T>(
  commands: readonly (T & { aliases?: readonly string[] })[] | undefined,
  name: string,
  commandName: (command: NoInfer<T>) => string
): T | undefined {
  // The inline handoff guard already reads `/CLEAR` as `/clear`, so the session layer must resolve the same
  // command for the same text. Otherwise the runtime clears the native thread while the desktop keeps its old
  // execution context, and a reconnect can resume the thread the user believed was reset.
  const spelling = name.toLowerCase()
  return (
    commands?.find((command) => commandName(command).toLowerCase() === spelling) ??
    commands?.find((command) => command.aliases?.some((alias) => alias.toLowerCase() === spelling))
  )
}

export function isAgentSkillName(name: string) {
  return /^skill:[\w.-]+(?::[\w.-]+)*$/.test(name)
}
