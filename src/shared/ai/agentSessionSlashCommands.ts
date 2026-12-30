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

// Coordinators must retain the current context and cannot own an independent goal loop.
export function isCoordinatorCommandAllowed(name: string) {
  return name !== 'clear' && name !== 'goal'
}

export function findAgentSlashCommand<T>(
  commands: readonly (T & { aliases?: readonly string[] })[] | undefined,
  name: string,
  commandName: (command: NoInfer<T>) => string
): T | undefined {
  return (
    commands?.find((command) => commandName(command) === name) ??
    commands?.find((command) => command.aliases?.includes(name))
  )
}

export function isAgentSkillName(name: string) {
  return /^skill:[\w.-]+(?::[\w.-]+)*$/.test(name)
}
