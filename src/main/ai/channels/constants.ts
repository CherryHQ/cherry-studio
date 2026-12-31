export const SLASH_COMMANDS = [
  { name: 'new', description: 'Start a new conversation' },
  { name: 'compact', description: 'Compact conversation history' },
  { name: 'help', description: 'Show available commands' },
  { name: 'whoami', description: 'Show chat info' }
] as const

type SlashCommandName = (typeof SLASH_COMMANDS)[number]['name']

// A word boundary also matches the hyphen in session commands such as /new-project.
const COMMAND_REGEX = new RegExp(`^\\/(${SLASH_COMMANDS.map((c) => c.name).join('|')})(?:\\s|$)`)

export function getSlashCommandName(text: string): SlashCommandName | undefined {
  return COMMAND_REGEX.exec(text)?.[1] as SlashCommandName | undefined
}

export function isSlashCommand(text: string): boolean {
  return COMMAND_REGEX.test(text)
}
