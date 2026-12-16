import i18n from 'i18next'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import { COMMAND_REPLACEMENT_SETTING } from '@cherrystudio/plugin-sdk'
import { defineExtensionPoint, defineUiPlugin, getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import type { MenuId } from '@cherrystudio/protocol/ui/menu'
import { ipcApi } from '@renderer/ipc'
import { commandService, pluginCommandHost, windowContributions, menuRegistryService } from '@renderer/services/command'
import { resolveKeybinding } from '@shared/utils/command'
import type { createPluginManifestSchema, PluginMenuLocation } from '@shared/utils/pluginManifest'

import { PluginHostBridge } from '../PluginHostBridge'
import { getPluginManifestJsonSchema, parseUiManifest, pluginThemePoint } from '../pluginManifest'
import { UiPluginRegistry } from '../uiPluginRegistry'

const manifest = {
  id: 'fixture.alpha',
  engines: { cherry: 1 },
  execution: 'trusted-worker',
  contributes: {
    commands: [{ id: 'show', titleKey: 'show', when: 'selected' }],
    menus: [{ location: 'agent.session.context', command: 'show', label: 'show', args: { view: 'detail' } }],
    keybindings: [{ command: 'show', key: 'CommandOrControl+U', when: 'ready' }]
  }
}
const command = 'plugin.fixture.alpha.show'

describe('Plugin contribution lifetime', () => {
  it('publishes only complete activations, including legacy single-command registrations', () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const observed: boolean[][] = []
    const ui = vi.fn()
    const locale = vi.fn()
    registry.subscribe(ui)
    registry.onI18nChange(locale)
    const snapshot = () => ['first', 'last'].map((name) => commandService.has('plugin.fixture.setup.' + name))
    const stop = menuRegistryService.subscribe(() =>
      observed.push([...snapshot(), registry.getSnapshot().plugins[0]?.enabled ?? false])
    )
    let fail = true
    const module = defineUiPlugin({
      id: 'fixture.setup',
      setup(ctx) {
        ctx.i18n.registerResources({ en: { key: 'test' } })
        ctx.commands.register({ id: 'first', titleKey: 'first', run: vi.fn() })
        ctx.commands.register({ id: 'last', titleKey: 'last', run: vi.fn() })
        if (fail) throw new Error('incomplete setup')
      }
    })
    try {
      expect(() => registry.registerPlugin(module)).toThrow('incomplete setup')
      expect(observed).toEqual([])
      expect(ui).not.toHaveBeenCalled()
      expect(locale).not.toHaveBeenCalled()
      fail = false
      const reg = registry.registerPlugin(module, { enabled: false })
      try {
        registry.enablePlugin(module.id)
        registry.disablePlugin(module.id)
        expect(observed).toEqual([
          [true, true, true],
          [false, false, false]
        ])
      } finally {
        reg.dispose()
      }
    } finally {
      stop()
    }
  })

  it('keeps staged slots private when command validation rejects the activation', () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const point = defineExtensionPoint<string>('fixture.staged', { maxPerPlugin: 1 })
    const cleanup = vi.fn()
    const changed = vi.fn()
    registry.subscribe(changed)
    const stop = menuRegistryService.subscribe(changed)
    const initial = registry.getSnapshot()
    const plugin = defineUiPlugin({
      id: 'fixture.staged',
      setup(ctx) {
        ctx.onDispose(cleanup)
        ctx.contribute(point, 'pending')
        expect(registry.getExtensions(point)).toEqual([])
        const action = { id: 'duplicate', titleKey: 'duplicate', run: vi.fn() }
        ctx.commands.register(action)
        ctx.commands.register(action)
      }
    })
    try {
      expect(() => registry.registerPlugin(plugin)).toThrow(/duplicate plugin command/)
      expect(cleanup).toHaveBeenCalledTimes(1)
      expect(registry.getSnapshot()).toBe(initial)
      expect(registry.getExtensions(point)).toEqual([])
      expect(commandService.has('plugin.fixture.staged.duplicate')).toBe(false)
      expect(changed).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })

  it('keeps the removal handle and notifies later readers when a subscriber throws', () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const stop = menuRegistryService.subscribe(() => {
      throw new Error('broken reader')
    })
    const seen: boolean[] = []
    const observe = menuRegistryService.subscribe(() => seen.push(commandService.has(command)))
    try {
      const reg = registry.registerManifest(manifest, vi.fn())
      reg.dispose()
      expect(seen).toEqual([true, false])
      expect(commandService.has(command)).toBe(false)
    } finally {
      stop()
      observe()
    }
  })

  it('rejects the 65th command across registrations without publishing the first 64', () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const observer = vi.fn()
    const stop = menuRegistryService.subscribe(observer)
    try {
      expect(() =>
        registry.registerPlugin(
          defineUiPlugin({
            id: 'fixture.limit',
            setup(ctx) {
              for (let i = 0; i < 65; i++) ctx.commands.register({ id: 'item' + i, titleKey: 'item', run: vi.fn() })
            }
          })
        )
      ).toThrow(/quota/)
      expect(observer).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })
  it('projects menu labels and disabled reasons from the current plugin bundle on each open', async () => {
    const ns = getPluginI18nNamespace(manifest.id)
    const originalLanguage = i18n.language
    const menu = new UiPluginRegistry(pluginCommandHost).registerPlugin(
      defineUiPlugin({
        id: manifest.id,
        setup(ctx) {
          ctx.commands.registerAll({
            commands: [],
            menus: [
              {
                location: 'topic.context',
                descriptor: {
                  type: 'command',
                  command: 'show',
                  label: 'show',
                  precondition: 'ready',
                  disabledReason: 'busy'
                }
              }
            ]
          })
        }
      })
    )
    const open = () => menuRegistryService.resolve('topic.context', {}, { ready: false }).items
    try {
      i18n.addResourceBundle('en-US', ns, { show: 'Show', busy: 'Busy' })
      i18n.addResourceBundle('fr-FR', ns, { show: 'Afficher', busy: 'Occupé' })
      await i18n.changeLanguage('en-US')
      expect(open()).toMatchObject([{ label: 'Show', disabledReason: 'Busy' }])
      await i18n.changeLanguage('fr-FR')
      expect(open()).toMatchObject([{ label: 'Afficher', disabledReason: 'Occupé' }])
    } finally {
      menu.dispose()
      i18n.removeResourceBundle('en-US', ns)
      i18n.removeResourceBundle('fr-FR', ns)
      await i18n.changeLanguage(originalLanguage)
    }
  })

  it('isolates theme and options IDs when two plugins reuse local names', () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const install = (id: string) =>
      registry.registerManifest({
        ...manifest,
        id,
        execution: 'declarative',
        contributes: {
          themes: [{ id: 'dark', label: 'Dark', colors: { text: '#ffffff' } }],
          workspaceOptions: [{ id: 'picker', provisionerId: 'fixture', schema: { fields: [] } }]
        }
      })
    const first = install('fixture.one')
    const second = install('fixture.two')
    first.dispose()
    expect(registry.getExtensions(pluginThemePoint)).toMatchObject([
      { contribution: { id: 'plugin.fixture.two.dark' } }
    ])
    expect(registry.getExtensions(agentWorkspaceProvisionerOptionsSlot)).toMatchObject([
      { contribution: { id: 'plugin.fixture.two.picker', provisionerId: 'fixture' } }
    ])
    second.dispose()
  })

  it.each([
    { location: 'chat.message.context', target: { messageId: 'a' } },
    { location: 'resource.context', target: { resourceId: 'notes' } }
  ] as const)('accepts $location menu entries from a trusted manifest', ({ location, target }) => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const source = {
      ...manifest,
      contributes: {
        ...manifest.contributes,
        menus: [{ ...manifest.contributes.menus[0], location }]
      }
    }
    const registration = registry.registerManifest(source, vi.fn())
    try {
      expect(menuRegistryService.resolve(location, target, { selected: true }).items).toMatchObject([{ command }])
    } finally {
      registration.dispose()
    }
  })
  it('limits public locations and static manifests to their capabilities', () => {
    type StaticManifest = Exclude<
      ReturnType<ReturnType<typeof createPluginManifestSchema>['parse']>,
      { execution: 'trusted-worker' }
    >
    expectTypeOf<PluginMenuLocation>().toExtend<MenuId>()
    expectTypeOf<Extract<'app.menu' | 'tray.menu', PluginMenuLocation>>().toBeNever()
    expectTypeOf<Extract<StaticManifest['contributes'], { commands?: unknown[] }>>().toBeNever()
    expectTypeOf(menuRegistryService).not.toHaveProperty('register')
    expectTypeOf(windowContributions).not.toHaveProperty('replace')
    expectTypeOf(commandService).not.toHaveProperty('register')
  })
  it('accepts only the owning plugin’s submenu namespace', () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const create = (location: string) =>
      registry.registerManifest(
        {
          ...manifest,
          contributes: {
            ...manifest.contributes,
            menus: [{ ...manifest.contributes.menus[0], location }],
            submenus: [{ location: 'agent.session.context', label: 'Tools', submenu: 'tools' }]
          }
        },
        vi.fn()
      )
    expect(() => create('plugin.fixture.other.tools')).toThrow()
    const handle = create('plugin.fixture.alpha.tools')
    try {
      expect(menuRegistryService.resolve('plugin.fixture.alpha.tools', {}, { selected: true }).items).toMatchObject([
        { command }
      ])
    } finally {
      handle.dispose()
    }
  })
  it.each(['app.menu', 'tray.menu', 'resource.other', 'resource.context.extra', 'resourceXcontext'])(
    'rejects undeclared menu location %s',
    (location) => {
      const menus = [{ ...manifest.contributes.menus[0], location }]
      expect(() => parseUiManifest({ ...manifest, contributes: { ...manifest.contributes, menus } })).toThrow()
    }
  )
  it('rejects direct execution escalation and malformed menu suffixes', () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const setup = vi.fn()
    for (const execution of ['data', 'sandboxed-ui', 'declarative', 'trusted-worker'] as const) {
      expect(() => registry.registerPlugin({ execution, id: 'fixture.direct', setup })).toThrow()
    }
    expect(setup).not.toHaveBeenCalled()
    for (const suffix of ['', 'other.item', 'invalid suffix', 'x'.repeat(129)]) {
      expect(() =>
        registry.registerPlugin(
          defineUiPlugin({
            id: 'fixture',
            setup(ctx) {
              ctx.commands.registerAll({
                commands: [],
                menus: [
                  {
                    location: `plugin.fixture.${suffix}`,
                    descriptor: {
                      type: 'command',
                      command: 'show',
                      label: 'show'
                    }
                  }
                ]
              })
            }
          })
        )
      ).toThrow()
    }
  })
  it('routes menu targets and keybindings through one lazy activation, then unloads all three', async () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const run = vi.fn(async () => {})
    const dispose = vi.fn()
    const activate = vi.fn(async () => ({ run, dispose }))
    const registration = registry.registerManifest(manifest, activate)
    const target = { sessionId: 'one' }
    const items = () => menuRegistryService.resolve('agent.session.context', target, { selected: true }).items
    const shortcut = (ready: boolean) =>
      resolveKeybinding(
        windowContributions.snapshot.bindings,
        { scope: 'renderer', binding: ['CommandOrControl', 'U'], context: { ready, selected: true } },
        (rule) => (commandService.has(rule.command) ? rule.command : undefined)
      )
    try {
      expect(menuRegistryService.resolve('agent.session.context', target, { selected: false }).items).toEqual([])
      expect(items()).toMatchObject([{ command, args: { view: 'detail' } }])
      expect(shortcut(false)).toBeUndefined()
      expect(shortcut(true)).toBe(command)
      const other = registry.registerManifest(
        { ...manifest, id: 'fixture.other', contributes: { commands: manifest.contributes.commands } },
        vi.fn()
      )
      other.dispose()
      expect(items()).toMatchObject([{ command, args: { view: 'detail' } }])
      expect(shortcut(true)).toBe(command)
      expect(activate).not.toHaveBeenCalled()
      await Promise.all([
        commandService.execute(command, target, { view: 'detail' }),
        commandService.execute(command, { sessionId: 'two' })
      ])
      expect(activate).toHaveBeenCalledExactlyOnceWith('onCommand:' + command)
      expect(run).toHaveBeenCalledWith('show', target, { view: 'detail' })
      expect(run).toHaveBeenCalledWith('show', { sessionId: 'two' }, undefined)
    } finally {
      registration.dispose()
    }
    expect(items()).toEqual([])
    expect(shortcut(true)).toBeUndefined()
    expect(commandService.has(command)).toBe(false)
    await Promise.resolve()
    expect(dispose).toHaveBeenCalledTimes(1)
  })
  it('publishes all entries together and never exposes a rejected candidate', () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const counts: number[] = []
    const observe = () =>
      counts.push(menuRegistryService.resolve('agent.session.context', {}, { selected: true }).items.length)
    const stop = menuRegistryService.subscribe(observe)
    const contributes = {
      ...manifest.contributes,
      menus: [...manifest.contributes.menus, { ...manifest.contributes.menus[0], label: 'other' }]
    }
    try {
      expect(() =>
        registry.registerManifest(
          { ...manifest, contributes: { ...contributes, keybindings: [{ command: 'missing', key: 'A' }] } },
          vi.fn()
        )
      ).toThrow()
      expect(counts).toEqual([])
      const reg = registry.registerManifest({ ...manifest, contributes }, vi.fn())
      reg.dispose()
      expect(counts).toEqual([2, 0])
    } finally {
      stop()
    }
  })

  it('restores replacement consent from settings and revokes it when the page is removed', async () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    let page: { dispose(): void }
    const on = vi.spyOn(ipcApi, 'on').mockReturnValue(() => {})
    const request = vi
      .spyOn(ipcApi, 'request')
      .mockResolvedValue({ generation: 1, values: { [COMMAND_REPLACEMENT_SETTING]: true } })
    try {
      const reg = registry.registerPlugin(
        defineUiPlugin({
          id: 'fixture.alpha',
          setup(ctx) {
            page = ctx.settings.register({
              titleKey: 'settings',
              schema: [{ key: COMMAND_REPLACEMENT_SETTING, type: 'boolean', labelKey: 'replace', defaultValue: false }]
            })
            ctx.commands.register({ id: 'show', titleKey: 'show', replaces: 'app.search', run: vi.fn() })
          }
        })
      )
      try {
        expect(windowContributions.snapshot.replacements).toHaveLength(1)
        await vi.waitFor(() => expect(windowContributions.snapshot.replacements[0].enabled()).toBe(true))
        page!.dispose()
        expect(windowContributions.snapshot.replacements).toHaveLength(0)
        expect(registry.getSettingsPage('fixture.alpha')).toBeUndefined()
        expect(commandService.has(command)).toBe(true)
      } finally {
        reg.dispose()
      }
    } finally {
      on.mockRestore()
      request.mockRestore()
    }
  })

  it('releases every activated worker and its commands over repeated installs', async () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const dispose = vi.fn()
    let subscriptions = 0
    const on = vi.spyOn(ipcApi, 'on').mockImplementation(() => {
      subscriptions++
      return () => {
        subscriptions--
      }
    })
    const request = vi.spyOn(ipcApi, 'request').mockResolvedValue({ generation: 0, values: {} })
    const install = () =>
      registry.registerManifest(
        {
          ...manifest,
          contributes: {
            ...manifest.contributes,
            commands: [{ ...manifest.contributes.commands[0], replaces: 'app.search' }],
            settings: {
              titleKey: 'settings',
              schema: [{ key: COMMAND_REPLACEMENT_SETTING, type: 'boolean', labelKey: 'replace', defaultValue: false }]
            }
          }
        },
        async () => ({ run: vi.fn(), dispose })
      )
    try {
      for (let i = 0; i < 100; i++) {
        const reg = install()
        try {
          expect(subscriptions).toBeGreaterThan(0)
          await commandService.execute(command)
        } finally {
          reg.dispose()
        }
        expect(subscriptions).toBe(0)
        expect(commandService.has(command)).toBe(false)
        expect(menuRegistryService.has('agent.session.context')).toBe(false)
      }
      await Promise.resolve()
      expect(dispose).toHaveBeenCalledTimes(100)
    } finally {
      on.mockRestore()
      request.mockRestore()
    }
  })
  it('prevents a late activation from installing a handler after disable', async () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const run = vi.fn()
    const dispose = vi.fn()
    const registration = registry.registerManifest(manifest, async () => ({ run, dispose }))
    const result = commandService.execute(command)
    registration.dispose()
    await expect(result).rejects.toThrow(/unloaded/)
    expect(run).not.toHaveBeenCalled()
    expect(commandService.has(command)).toBe(false)
    expect(dispose).toHaveBeenCalledTimes(1)
  })
  it('rejects privilege escalation and future engines while accepting pure options schemas', () => {
    expect(getPluginManifestJsonSchema()).toHaveProperty('oneOf')
    for (const execution of ['data', 'declarative', 'sandboxed-ui'])
      expect(() => parseUiManifest({ ...manifest, execution })).toThrow()
    expect(() => parseUiManifest({ ...manifest, engines: { cherry: 2 } })).toThrow()
    const options = {
      id: 'picker',
      provisionerId: 'fixture',
      schema: { fields: [{ key: 'label', label: 'Label', type: 'text' }] }
    }
    const registry = new UiPluginRegistry(pluginCommandHost)
    const data = { ...manifest, execution: 'declarative', contributes: { workspaceOptions: [options] } }
    expect(() =>
      parseUiManifest({ ...data, contributes: { workspaceOptions: [{ ...options, component: () => null }] } })
    ).toThrow()
    expect(() => registry.registerManifest(data, vi.fn())).toThrow()
    registry.registerManifest(data)
    expect(registry.getExtensions(agentWorkspaceProvisionerOptionsSlot)).toMatchObject([
      { contribution: { ...options, id: 'plugin.fixture.alpha.picker' } }
    ])
  })
})

describe('Outbound plugin actions', () => {
  it('requires the right surface, strict input and a transient activation, with a per-plugin rate limit', async () => {
    let active = false
    const openExternalUrl = vi.fn()
    const bridge = new PluginHostBridge({ openExternalUrl }, undefined, () => active)
    const input = { url: 'https://example.org/' }
    expect(bridge.has('worker', 'openExternalUrl')).toBe(false)
    expect(new PluginHostBridge({ sendMessage: vi.fn() }).has('panel', 'sendMessage')).toBe(false)
    await expect(bridge.invoke('fixture.a', 'worker', 'openExternalUrl', input)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED'
    })
    await expect(
      bridge.invoke('fixture.a', 'panel', 'openExternalUrl', { ...input, gesture: true })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(bridge.invoke('fixture.a', 'panel', 'openExternalUrl', input)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED'
    })
    active = true
    await bridge.invoke('fixture.a', 'panel', 'openExternalUrl', input)
    await expect(bridge.invoke('fixture.a', 'panel', 'openExternalUrl', input)).rejects.toMatchObject({
      code: 'RATE_LIMITED'
    })
    expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(input)
  })
  it('checks ownership using host state and requires user confirmation for foreign resources', async () => {
    const updateResource = vi.fn()
    const confirm = vi.fn(async () => false)
    const bridge = new PluginHostBridge(
      { updateResource },
      { owner: async () => 'fixture.owner', confirm },
      () => false
    )
    const input = { resourceId: 'one', value: { name: 'Next' } }
    await expect(bridge.invoke('fixture.other', 'worker', 'updateResource', input)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED'
    })
    await bridge.invoke('fixture.owner', 'worker', 'updateResource', input)
    expect(confirm).toHaveBeenCalledExactlyOnceWith('fixture.other', 'one', input)
    expect(updateResource).toHaveBeenCalledExactlyOnceWith(input)
  })
})
