import type { RuntimeCommand, RuntimeCommandCatalog } from '@cherrystudio/agent-runtime'

export const codexCommandCatalog = { liveCatalog: 'query' } as const satisfies RuntimeCommandCatalog

export interface CodexCommand extends RuntimeCommand {
  aliases?: string[]
  builtin: boolean
}

type CommandResult = string | { prompt: string } | { running: true }

export interface CommandDefinition<Session, Turn> extends Pick<
  CodexCommand,
  'name' | 'description' | 'aliases' | 'subcommands' | 'goalStatus' | 'submitAsMessage' | 'requiresIdle'
> {
  /** Omit for exact, argument-free commands such as /clear. */
  available?(session: Session): boolean
  argumentHint?: string
  run(session: Session, turn: Turn, args: string): CommandResult | Promise<CommandResult>
}

export function findCodexCommand<S, T>(definitions: readonly CommandDefinition<S, T>[], name: string) {
  // The catalog is lowercase, and the app's handoff guard already reads `/CLEAR` as `/clear`, so a typed
  // uppercase command must resolve to the same definition. Otherwise it is sent as a plain message with the
  // handoff history already suppressed, which loses the task materials and never clears the context.
  const spelling = name.toLowerCase()
  return definitions.find((command) => command.name === spelling || command.aliases?.includes(spelling))
}
