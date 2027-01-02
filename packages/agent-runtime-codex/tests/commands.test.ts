import { describe, expect, it } from 'vitest'

import { findCodexCommand, type CommandDefinition } from '../src/commands'

const definitions = [
  { name: 'clear', aliases: ['new'], builtin: true, run: () => 'cleared' },
  { name: 'model', argumentHint: '<name>', builtin: true, run: () => 'model' }
] as unknown as readonly CommandDefinition<unknown, unknown>[]

describe('findCodexCommand', () => {
  it('matches an argument-free command whatever its case', () => {
    expect(findCodexCommand(definitions, 'clear')?.name).toBe('clear')
    expect(findCodexCommand(definitions, 'CLEAR')?.name).toBe('clear')
    expect(findCodexCommand(definitions, 'Clear')?.name).toBe('clear')
  })

  it('matches an alias whatever its case', () => {
    expect(findCodexCommand(definitions, 'NEW')?.name).toBe('clear')
  })

  it('still matches a command that takes arguments', () => {
    expect(findCodexCommand(definitions, 'MODEL')?.name).toBe('model')
  })

  it('returns nothing for a command the catalog does not define', () => {
    expect(findCodexCommand(definitions, 'nope')).toBeUndefined()
  })
})
