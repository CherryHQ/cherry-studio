import { describe, expect, it } from 'vitest'

import { findAgentSlashCommand } from '../agentSessionSlashCommands'

const commands = [
  { name: 'clear', aliases: ['new'] },
  { name: 'compact' }
]

const byName = (command: { name: string }) => command.name

describe('findAgentSlashCommand', () => {
  it('resolves a command whatever its case', () => {
    expect(findAgentSlashCommand(commands, 'clear', byName)?.name).toBe('clear')
    expect(findAgentSlashCommand(commands, 'CLEAR', byName)?.name).toBe('clear')
    expect(findAgentSlashCommand(commands, 'Clear', byName)?.name).toBe('clear')
  })

  it('resolves an alias whatever its case', () => {
    expect(findAgentSlashCommand(commands, 'NEW', byName)?.name).toBe('clear')
  })

  it('returns nothing for a command it does not know', () => {
    expect(findAgentSlashCommand(commands, 'nope', byName)).toBeUndefined()
  })
})
