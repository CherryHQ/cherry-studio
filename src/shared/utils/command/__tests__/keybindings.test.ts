import { describe, expect, it } from 'vitest'

import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import type { RegisteredKeybindingRule, SupportedPlatform } from '@shared/types/command'

import { parseContextExpr } from '../contextExpr'
import {
  type CommandId,
  commandShortcutPreferenceKey,
  findCommandDefinition,
  REGISTERED_COMMANDS,
  REGISTERED_KEYBINDINGS
} from '../definitions'
import {
  findKeybindingConflicts,
  getCommandAccelerator,
  getCommandDefaultShortcutPreference,
  resolveCommandByKeybinding,
  resolveCommandKeybinding,
  resolveCommandShortcutPreference
} from '../keybindings'

const testRule = (
  command: CommandId,
  patch: Partial<RegisteredKeybindingRule<CommandId>> = {}
): RegisteredKeybindingRule<CommandId> => ({
  command,
  defaultBinding: ['CommandOrControl', 'N'],
  scope: 'renderer',
  preferenceKey: commandShortcutPreferenceKey(command),
  ...patch
})

describe('command definitions', () => {
  it('has a keybinding rule for every command', () => {
    const keybindingCommands = new Set(REGISTERED_KEYBINDINGS.map((rule) => rule.command))

    for (const command of REGISTERED_COMMANDS) {
      expect(keybindingCommands.has(command.id), `missing keybinding for ${command.id}`).toBe(true)
    }
  })

  it('binds permanent delete to CommandOrControl+Backspace', () => {
    expect(findCommandDefinition('resource.delete_permanently')).toMatchObject({
      id: 'resource.delete_permanently',
      scope: 'renderer',
      titleKey: 'settings.shortcuts.delete_current_list_item'
    })
    expect(getCommandDefaultShortcutPreference('resource.delete_permanently')).toEqual({
      binding: ['CommandOrControl', 'Backspace'],
      enabled: true
    })
    expect(DefaultPreferences.default['shortcut.resource.delete_permanently']).toEqual({
      binding: ['CommandOrControl', 'Backspace'],
      enabled: true
    })
  })

  // Registration reads the preference default, never the rule: an empty binding there means
  // "the user cleared this", so it is deliberately not backfilled from `defaultBinding`. A rule
  // whose two defaults disagree therefore ships a shortcut that is dead on a fresh install.
  it('ships every declared default binding in the preference defaults', () => {
    for (const rule of REGISTERED_KEYBINDINGS) {
      // `in`, not Array.isArray: ShortcutBinding is a readonly array, which Array.isArray
      // (typed `arg is any[]`) cannot narrow out of the union.
      const declared = 'default' in rule.defaultBinding ? rule.defaultBinding.default : rule.defaultBinding

      expect(DefaultPreferences.default[rule.preferenceKey]?.binding, rule.command).toEqual(declared)
    }
  })
})

describe('commandShortcutPreferenceKey', () => {
  it('uses command ids as shortcut preference keys', () => {
    expect(commandShortcutPreferenceKey('topic.create')).toBe('shortcut.topic.create')
  })
})

describe('command shortcut preferences', () => {
  it('has unique preference keys and schema defaults for every keybinding', () => {
    const keys = REGISTERED_KEYBINDINGS.map((rule) => rule.preferenceKey)
    expect(new Set(keys).size).toBe(keys.length)

    for (const rule of REGISTERED_KEYBINDINGS) {
      const resolved = getCommandDefaultShortcutPreference(rule.command)
      expect(Array.isArray(resolved?.binding), `missing default binding for ${rule.command}`).toBe(true)
      expect(typeof resolved?.enabled, `missing default enabled flag for ${rule.command}`).toBe('boolean')
    }
  })

  it('merges user values with command defaults', () => {
    expect(resolveCommandShortcutPreference('chat.message.search', { binding: [], enabled: true })?.binding).toEqual([])
    expect(resolveCommandShortcutPreference('chat.message.search', { binding: ['Alt', 'L'], enabled: false })).toEqual({
      binding: ['Alt', 'L'],
      enabled: false
    })
  })

  it('lets a user shortcut override the platform-specific default', () => {
    expect(resolveCommandShortcutPreference('tab.next', { binding: ['Alt', 'J'], enabled: true }, 'darwin')).toEqual({
      binding: ['Alt', 'J'],
      enabled: true
    })
    expect(resolveCommandShortcutPreference('tab.next', { binding: [], enabled: true })?.binding).toEqual([])
  })
})

describe('resolveCommandKeybinding', () => {
  it('uses user preference when provided', () => {
    const resolved = resolveCommandKeybinding({
      command: 'topic.create',
      preference: { binding: ['Alt', 'N'], enabled: true },
      context: {},
      platform: 'darwin'
    })

    expect(resolved?.binding).toEqual(['Alt', 'N'])
  })

  it('respects disabled and cleared bindings', () => {
    expect(
      resolveCommandKeybinding({
        command: 'topic.create',
        preference: { binding: ['CommandOrControl', 'N'], enabled: false },
        context: {}
      })?.enabled
    ).toBe(false)

    expect(
      resolveCommandKeybinding({
        command: 'topic.create',
        preference: { binding: [], enabled: true },
        context: {}
      })?.binding
    ).toEqual([])
  })

  it('filters by context and platform', () => {
    expect(resolveCommandKeybinding({ command: 'quick_assistant.toggle', context: {} })).toBeUndefined()

    expect(
      resolveCommandKeybinding({
        command: 'selection.toggle',
        context: { 'feature.selection.enabled': true },
        platform: 'linux'
      })?.binding
    ).toEqual([])
  })
})

describe('resolveCommandByKeybinding', () => {
  it('routes Ctrl+K to previous-turn navigation only while the message list has focus', () => {
    const resolve = (focused: boolean) =>
      resolveCommandByKeybinding({
        binding: ['CommandOrControl', 'K'],
        context: { 'chat.messages.focused': focused },
        platform: 'darwin',
        scope: 'renderer'
      })

    expect(resolve(true)).toBe('chat.message.focus_prev')
    expect(resolve(false)).toBe('chat.context.toggle_new')
  })

  describe.each([
    ['J', 'chat.message.focus_next', 'agent.workbench.open_terminal'],
    ['K', 'chat.message.focus_prev', 'chat.context.toggle_new']
  ] as const)('shared %s key', (key, navigation, other) => {
    it.each(['darwin', 'win32', 'linux'] as const)('respects defaults and distinct rebinds on %s', (platform) => {
      const context = { 'agent.workbench.active': true, 'chat.messages.focused': true }
      const defaultBinding = ['CommandOrControl', key] as const
      const customBinding = ['CommandOrControl', 'Shift', key] as const
      const customPreference = { binding: customBinding, enabled: true }
      const resolve = (options: Partial<Parameters<typeof resolveCommandByKeybinding>[0]> = {}) =>
        resolveCommandByKeybinding({ binding: defaultBinding, context, platform, scope: 'renderer', ...options })

      expect(resolve({ binding: customBinding, preferences: { [other]: customPreference } })).toBe(other)
      expect(resolve()).toBe(navigation)
      expect(resolve({ context: { ...context, 'chat.messages.focused': false } })).toBe(other)
      expect(resolve({ preferences: { [other]: customPreference } })).toBe(navigation)
      for (const preference of [
        customPreference,
        { binding: [], enabled: true },
        { binding: defaultBinding, enabled: false }
      ]) {
        expect(resolve({ preferences: { [navigation]: preference } })).toBe(other)
      }
      expect(
        resolve({ binding: customBinding, preferences: { [other]: { ...customPreference, enabled: false } } })
      ).toBeUndefined()

      for (const [command, counterpart] of [
        [other, navigation],
        [navigation, other]
      ] as const) {
        expect(
          findKeybindingConflicts({ command, platform, preference: { binding: defaultBinding, enabled: true } })
        ).toEqual([])
        expect(findKeybindingConflicts({ command, platform, preference: customPreference })).toEqual([])
        expect(
          findKeybindingConflicts({
            command,
            platform,
            preference: customPreference,
            preferences: { [counterpart]: customPreference }
          })
        ).toEqual([
          expect.objectContaining({
            command,
            conflictingCommand: counterpart,
            trigger: 'primary',
            conflictingTrigger: 'primary'
          })
        ])
      }
    })
  })

  it('preserves the original guards on a rebound terminal command', () => {
    for (const context of [
      { 'agent.workbench.active': false },
      { 'agent.workbench.active': true, 'input.focused': true },
      { 'agent.workbench.active': true, 'webview.focused': true }
    ]) {
      const binding = ['CommandOrControl', 'Shift', 'J'] as const
      expect(
        resolveCommandByKeybinding({
          binding,
          context: { ...context, 'chat.messages.focused': true },
          preferences: { 'agent.workbench.open_terminal': { binding, enabled: true } },
          scope: 'renderer'
        })
      ).toBeUndefined()
    }
  })
  it.each(['win32', 'darwin', 'linux'] as const)(
    'reserves editable input for typing instead of creating topics on %s',
    (platform) => {
      for (const preference of [undefined, { binding: ['CommandOrControl', 'U'], enabled: true }] as const) {
        const binding = preference?.binding ?? (['CommandOrControl', 'N'] as const)
        for (const context of [{ 'input.focused': true }, { 'input.focused': false }, {}]) {
          const options = { platform, context }
          const resolved = resolveCommandKeybinding({ ...options, command: 'topic.create', preference })
          const command = resolveCommandByKeybinding({
            ...options,
            binding,
            preferences: { 'topic.create': preference }
          })

          expect(resolved?.binding).toEqual(context['input.focused'] ? undefined : binding)
          expect(command).toBe(context['input.focused'] ? undefined : 'topic.create')
        }
      }
    }
  )

  it('does not resolve disabled, cleared, unsupported, or unavailable commands', () => {
    expect(
      resolveCommandByKeybinding({
        binding: ['CommandOrControl', 'N'],
        preferences: { 'topic.create': { binding: ['CommandOrControl', 'N'], enabled: false } },
        context: {},
        scope: 'renderer'
      })
    ).toBeUndefined()

    expect(
      resolveCommandByKeybinding({
        binding: ['CommandOrControl', 'N'],
        preferences: { 'topic.create': { binding: [], enabled: true } },
        context: {},
        scope: 'renderer'
      })
    ).toBeUndefined()

    expect(
      resolveCommandByKeybinding({
        binding: ['CommandOrControl', 'E'],
        context: { 'feature.quick_assistant.enabled': true },
        scope: 'main'
      })
    ).toBeUndefined()

    expect(
      resolveCommandByKeybinding({
        binding: ['CommandOrControl', 'E'],
        preferences: { 'quick_assistant.toggle': { binding: ['CommandOrControl', 'E'], enabled: true } },
        context: { 'feature.quick_assistant.enabled': true },
        scope: 'main'
      })
    ).toBe('quick_assistant.toggle')

    expect(
      resolveCommandByKeybinding({
        binding: ['CommandOrControl', 'N'],
        context: {},
        platform: 'linux',
        scope: 'renderer',
        canExecuteCommand: () => false
      })
    ).toBeUndefined()
  })
})

describe('findKeybindingConflicts', () => {
  it('does not report conflicts for the same command', () => {
    expect(
      findKeybindingConflicts({
        command: 'topic.create',
        preference: { binding: ['CommandOrControl', 'N'], enabled: true },
        rules: [testRule('topic.create')]
      })
    ).toEqual([])
  })

  it('reports different commands with the same binding when contexts can overlap', () => {
    expect(
      findKeybindingConflicts({
        command: 'topic.create',
        preference: { binding: ['CommandOrControl', 'N'], enabled: true },
        preferences: { 'app.search': { binding: ['CommandOrControl', 'N'], enabled: true } }
      })
    ).toEqual([
      expect.objectContaining({
        command: 'topic.create',
        conflictingCommand: 'app.search',
        trigger: 'primary',
        conflictingTrigger: 'primary'
      })
    ])
  })

  it('registers keypad-Enter bindings under the canonical Electron accelerator', () => {
    expect(getCommandAccelerator(['CommandOrControl', 'numenter'])).toBe('CommandOrControl+Enter')
  })

  it('treats keypad Enter and main Return as one trigger when matching', () => {
    expect(
      findKeybindingConflicts({
        command: 'topic.create',
        preference: { binding: ['CommandOrControl', 'numenter'], enabled: true },
        preferences: { 'app.search': { binding: ['CommandOrControl', 'Enter'], enabled: true } },
        rules: [testRule('topic.create'), testRule('app.search')]
      })
    ).toEqual([
      expect.objectContaining({
        command: 'topic.create',
        conflictingCommand: 'app.search'
      })
    ])

    expect(
      findKeybindingConflicts({
        command: 'topic.create',
        preference: { binding: ['CommandOrControl', 'N'], enabled: true },
        preferences: { 'app.search': { binding: ['CommandOrControl', 'numenter'], enabled: true } },
        rules: [testRule('topic.create'), testRule('app.search')]
      })
    ).toEqual([])
  })

  it('reports main-process shortcuts that shadow a renderer binding', () => {
    expect(
      findKeybindingConflicts({
        command: 'topic.create',
        preference: { binding: ['CommandOrControl', '='], enabled: true }
      })
    ).toEqual([
      expect.objectContaining({
        command: 'topic.create',
        conflictingCommand: 'app.zoom.in',
        trigger: 'primary',
        conflictingTrigger: 'primary'
      })
    ])

    expect(
      findKeybindingConflicts({
        command: 'topic.create',
        preference: { binding: ['CommandOrControl', 'Shift', '='], enabled: true }
      })
    ).toEqual([
      expect.objectContaining({
        command: 'topic.create',
        conflictingCommand: 'app.zoom.in',
        trigger: 'primary',
        conflictingTrigger: 'additional'
      })
    ])
  })

  it('ignores conflicts when platforms cannot overlap', () => {
    expect(
      findKeybindingConflicts({
        command: 'topic.create',
        preference: { binding: ['CommandOrControl', 'N'], enabled: true },
        preferences: { 'app.search': { binding: ['CommandOrControl', 'N'], enabled: true } },
        rules: [
          testRule('topic.create', { supportedPlatforms: ['darwin'] }),
          testRule('app.search', { supportedPlatforms: ['win32'] })
        ]
      })
    ).toEqual([])
  })

  it('treats the fixed window-close accelerator as taken on darwin only', () => {
    // The native close role consumes the keys before the renderer sees them, so
    // remapping a command onto it must warn where the app menu exists.
    expect(
      findKeybindingConflicts({
        command: 'topic.create',
        preference: { binding: ['CommandOrControl', 'Shift', 'W'], enabled: true },
        platform: 'darwin'
      })
    ).toEqual([
      expect.objectContaining({
        command: 'topic.create',
        conflictingCommand: 'app.window.close'
      })
    ])

    expect(
      findKeybindingConflicts({
        command: 'topic.create',
        preference: { binding: ['CommandOrControl', 'Shift', 'W'], enabled: true },
        platform: 'win32'
      })
    ).toEqual([])
  })

  it('ignores different commands with mutually exclusive when clauses', () => {
    expect(
      findKeybindingConflicts({
        command: 'topic.create',
        preference: { binding: ['CommandOrControl', 'N'], enabled: true },
        preferences: { 'app.search': { binding: ['CommandOrControl', 'N'], enabled: true } },
        rules: [
          testRule('topic.create', { when: parseContextExpr('chat.active'), whenSource: 'chat.active' }),
          testRule('app.search', { when: parseContextExpr('!chat.active'), whenSource: '!chat.active' })
        ]
      })
    ).toEqual([])
  })

  it('checks additional bindings as trigger bindings', () => {
    expect(
      findKeybindingConflicts({
        command: 'app.zoom.in',
        preference: { binding: ['CommandOrControl', '='], enabled: true },
        preferences: { 'app.search': { binding: ['CommandOrControl', 'numadd'], enabled: true } },
        rules: [
          testRule('app.zoom.in', {
            scope: 'main',
            defaultBinding: ['CommandOrControl', '='],
            additionalBindings: [['CommandOrControl', 'numadd']]
          }),
          testRule('app.search', { scope: 'main', defaultBinding: ['CommandOrControl', 'numadd'] })
        ]
      })
    ).toEqual([
      expect.objectContaining({
        command: 'app.zoom.in',
        conflictingCommand: 'app.search',
        trigger: 'additional',
        conflictingTrigger: 'primary'
      })
    ])
  })

  it.each(['darwin', 'win32', 'linux'] as const)(
    'keeps conversation and topic defaults separate on %s and honors explicit overrides',
    (platform) => {
      for (const [command, key] of [
        ['chat.conversation.next', 'N'],
        ['chat.conversation.prev', 'P']
      ] as const) {
        const fallback = getCommandDefaultShortcutPreference(command, platform)!
        expect(fallback.binding).toEqual(['CommandOrControl', 'Alt', key])
        expect(findKeybindingConflicts({ command, platform, preference: fallback })).toEqual([])
        expect(resolveCommandShortcutPreference(command, { binding: [], enabled: true }, platform)?.binding).toEqual([])
        const rebind = { binding: ['CommandOrControl', 'Shift', key] as const, enabled: false }
        expect(resolveCommandShortcutPreference(command, rebind, platform)).toEqual(rebind)
      }
      expect(getCommandDefaultShortcutPreference('topic.next', platform)?.binding).toEqual([
        'CommandOrControl',
        'Alt',
        'Down'
      ])
      expect(getCommandDefaultShortcutPreference('topic.prev', platform)?.binding).toEqual([
        'CommandOrControl',
        'Alt',
        'Up'
      ])
    }
  )

  it('keeps default registered keybindings free of hard conflicts', () => {
    for (const rule of REGISTERED_KEYBINDINGS) {
      const preference = getCommandDefaultShortcutPreference(rule.command, 'darwin')
      if (!preference) continue

      expect(
        findKeybindingConflicts({
          command: rule.command,
          preference,
          platform: 'darwin'
        }),
        `unexpected default conflict for ${rule.command}`
      ).toEqual([])
    }
  })

  it('keeps Cmd/Ctrl+T exclusive to topic.rename across all platforms (including disabled defaults) and leaves extra workbench shortcuts empty', () => {
    const platforms: readonly SupportedPlatform[] = ['darwin', 'win32', 'linux']

    for (const targetPlatform of platforms) {
      // Force-enable every non-empty default binding to ensure disabled items never secretly duplicate keys either.
      const allNonEmptyDefaultsEnabled = Object.fromEntries(
        REGISTERED_KEYBINDINGS.flatMap((rule) => {
          const pref = getCommandDefaultShortcutPreference(rule.command, targetPlatform)
          return pref?.binding.length ? [[rule.command, { binding: pref.binding, enabled: true }]] : []
        })
      )

      for (const rule of REGISTERED_KEYBINDINGS) {
        const pref = allNonEmptyDefaultsEnabled[rule.command]
        if (!pref) continue

        expect(
          findKeybindingConflicts({
            command: rule.command,
            preference: pref,
            preferences: allNonEmptyDefaultsEnabled,
            platform: targetPlatform
          }),
          `unexpected duplicate declared default on ${targetPlatform} for ${rule.command}`
        ).toEqual([])
      }

      const cmdTOwners = REGISTERED_KEYBINDINGS.filter((rule) => {
        const resolved = getCommandDefaultShortcutPreference(rule.command, targetPlatform)
        return (
          resolved?.binding.length === 2 && resolved.binding[0] === 'CommandOrControl' && resolved.binding[1] === 'T'
        )
      }).map((rule) => rule.command)

      expect(cmdTOwners, `Cmd/Ctrl+T owners on ${targetPlatform}`).toEqual(['topic.rename'])

      expect(getCommandDefaultShortcutPreference('agent.workbench.open_terminal', targetPlatform)).toEqual({
        binding: ['CommandOrControl', 'J'],
        enabled: true
      })
      for (const unallocated of [
        'agent.workbench.toggle_bottom',
        'agent.workbench.new_tab',
        'agent.workbench.open_files',
        'agent.workbench.open_changes',
        'agent.workbench.open_browser',
        'agent.workbench.open_trace'
      ] as const) {
        expect(getCommandDefaultShortcutPreference(unallocated, targetPlatform)).toEqual({
          binding: [],
          enabled: false
        })
      }
    }
  })
})
