import { describe, expect, it } from 'vitest'

import { parseCommand } from '../commandParser'
import { canonicalOption, interpretCommand, resolveCommandWords } from '../commandSemantics'
import { evaluateCommandPolicy, resolveInvocationCommands } from '../policyEvaluator'
import { isReadOnlyCommand } from '../readOnlyCommand'

describe('commandSemantics Object.prototype key safety', () => {
  it('treats Object.prototype property names as ordinary commands instead of wrappers or PowerShell aliases', () => {
    expect(resolveCommandWords(['toString'])).toEqual({
      command: 'toString',
      args: [],
      offset: 0,
      elevated: false,
      wrappers: []
    })
    expect(resolveCommandWords(['toString', '-v'])).toEqual({
      command: 'toString',
      args: ['-v'],
      offset: 0,
      elevated: false,
      wrappers: []
    })
    expect(resolveCommandWords(['constructor'], true, true)).toEqual({
      command: 'constructor',
      args: [],
      offset: 0,
      elevated: false,
      wrappers: []
    })
  })

  it('ignores inherited Object.prototype and Function.prototype keys in canonicalOption', async () => {
    const parsedToString = await parseCommand('cmd toString', 'bash')
    const cmdToString = interpretCommand(parsedToString.commands[0])!
    expect(canonicalOption(cmdToString, 'name')).toBe('name')

    const parsedPush = await parseCommand('git push origin main', 'bash')
    const cmdPush = interpretCommand(parsedPush.commands[0])!
    expect(canonicalOption(cmdPush, 'toString')).toBe('toString')
  })

  it('resolves commands whose executable or first subcommand matches Object.prototype keys', async () => {
    const rg = await resolveInvocationCommands('rg toString src', 'bash')
    expect(rg.complete).toBe(true)
    expect(rg.commands.map((c) => ({ executable: c.executable, subcommands: c.subcommands }))).toEqual([
      { executable: 'rg', subcommands: ['toString', 'src'] }
    ])

    const git = await resolveInvocationCommands('git toString -v', 'bash')
    expect(git.commands.map((c) => ({ executable: c.executable, subcommands: c.subcommands }))).toEqual([
      { executable: 'git', subcommands: ['toString'] }
    ])

    const hasOwn = await resolveInvocationCommands('hasOwnProperty foo', 'bash')
    expect(hasOwn.complete).toBe(true)
    expect(hasOwn.commands.map((c) => ({ executable: c.executable, subcommands: c.subcommands }))).toEqual([
      { executable: 'hasOwnProperty', subcommands: ['foo'] }
    ])
  })

  it('keeps read-only classification and policy evaluation accurate when arguments match Object.prototype keys', async () => {
    await expect(isReadOnlyCommand('rg toString src', 'bash')).resolves.toBe(true)
    await expect(isReadOnlyCommand('grep constructor src/index.ts', 'bash')).resolves.toBe(true)
    await expect(isReadOnlyCommand('echo valueOf', 'bash')).resolves.toBe(true)

    expect((await evaluateCommandPolicy({ command: 'rg toString src', dialect: 'bash' })).effect).toBe('allow')
    expect(
      (
        await evaluateCommandPolicy({
          command: 'echo toString && rm -rf build',
          builtinRole: 'assistant',
          dialect: 'bash'
        })
      ).effect
    ).toBe('deny')
  })
})
