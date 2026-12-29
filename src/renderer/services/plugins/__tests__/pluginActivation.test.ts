import i18n from 'i18next'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import { COMMAND_REPLACEMENT_SETTING } from '@cherrystudio/plugin-sdk'
import { defineExtensionPoint, defineUiPlugin, getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import { agentRightPanelSlot, agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import { ipcApi } from '@renderer/ipc'
import { commandService, pluginCommandHost, windowContributions, menuRegistryService } from '@renderer/services/command'
import { resolveKeybinding } from '@shared/utils/command'
import type { createPluginManifestSchema } from '@shared/utils/pluginManifest'

import { parseUiManifest, pluginThemePoint } from '../pluginManifest'
import { UiPluginRegistry } from '../uiPluginRegistry'

const manifest = { id: 'fixture.alpha', engines: { cherry: 1 } }
const command = 'plugin.fixture.alpha.show'

function commandPlugin(run = vi.fn(), activate?: (event: string) => Promise<void>) {
  return defineUiPlugin({
    id: manifest.id,
    setup(ctx) {
      ctx.commands.registerAll({
        commands: [{ id: 'show', titleKey: 'show', run, activate }],
        menus: [
          {
            location: 'agent.session.context',
            descriptor: { type: 'command', command: 'show', label: 'show', when: 'selected', args: { view: 'detail' } }
          }
        ],
        keybindings: [{ command: 'show', key: 'CommandOrControl+U', when: 'ready && selected' }]
      })
    }
  })
}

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
      const reg = registry.registerPlugin(commandPlugin())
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

  it('loads only static contributions over IPC and removes them by installation', async ({ onTestFinished }) => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const request = vi.spyOn(ipcApi, 'request')
    onTestFinished(() => request.mockRestore())
    const themes = [{ id: 'dark', label: 'Dark', colors: { text: '#ffffff' } }]
    const install = async (id: string, execution: string, contributes: unknown) => {
      request.mockResolvedValueOnce({ ...manifest, id, execution, contributes })
      await registry.sync({ id, installState: 'installed-enabled' })
      expect(request).toHaveBeenLastCalledWith('plugin.ui_manifest', { pluginId: id })
    }
    await install('fixture.one', 'data', { themes })
    await install('fixture.two', 'declarative', {
      themes,
      workspaceOptions: [{ id: 'picker', provisionerId: 'fixture', schema: { fields: [] } }],
      panels: [{ id: 'news', title: 'News', view: { mode: 'declarative', entry: 'hello' } }]
    })
    expect(registry.getExtensions(pluginThemePoint)).toHaveLength(2)
    await registry.sync({ id: 'fixture.one', installState: 'installed-disabled' })
    expect(registry.getExtensions(pluginThemePoint)).toMatchObject([
      { contribution: { id: 'plugin.fixture.two.dark' } }
    ])
    expect(registry.getExtensions(agentWorkspaceProvisionerOptionsSlot)).toMatchObject([
      { contribution: { id: 'plugin.fixture.two.picker', provisionerId: 'fixture' } }
    ])
    expect(registry.getExtensions(agentRightPanelSlot)).toMatchObject([
      { contribution: { id: 'plugin.fixture.two.news', view: { mode: 'declarative', entry: 'hello' } } }
    ])
    await install('fixture.two', 'trusted-worker', { themes, commands: [{ id: 'show', titleKey: 'show' }] })
    expect(registry.getExtensions(pluginThemePoint)).toEqual([])
    expect(registry.getExtensions(agentWorkspaceProvisionerOptionsSlot)).toEqual([])
    expect(registry.getExtensions(agentRightPanelSlot)).toEqual([])
    expect(commandService.has('plugin.fixture.two.show')).toBe(false)
  })

  it('limits public locations and static manifests to their capabilities', () => {
    type StaticManifest = ReturnType<ReturnType<typeof createPluginManifestSchema>['parse']>
    expectTypeOf<StaticManifest['execution']>().toEqualTypeOf<'data' | 'declarative' | 'sandboxed-ui'>()
    expectTypeOf<Extract<StaticManifest['contributes'], { commands?: unknown[] }>>().toBeNever()
    expectTypeOf(menuRegistryService).not.toHaveProperty('register')
    expectTypeOf(windowContributions).not.toHaveProperty('replace')
    expectTypeOf(commandService).not.toHaveProperty('register')
  })

  it('accepts only the owning plugin’s submenu namespace', () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const create = (location: `plugin.${string}.tools`) =>
      registry.registerPlugin(
        defineUiPlugin({
          id: manifest.id,
          setup(ctx) {
            ctx.commands.registerAll({
              commands: [{ id: 'show', titleKey: 'show', run: vi.fn() }],
              menus: [
                { location, descriptor: { type: 'command', command: 'show', label: 'show' } },
                {
                  location: 'agent.session.context',
                  descriptor: { type: 'submenu', label: 'Tools', submenu: 'plugin.fixture.alpha.tools' }
                }
              ]
            })
          }
        })
      )
    expect(() => create('plugin.fixture.other.tools')).toThrow()
    const handle = create('plugin.fixture.alpha.tools')
    try {
      expect(menuRegistryService.resolve('plugin.fixture.alpha.tools', {}, {}).items).toMatchObject([{ command }])
    } finally {
      handle.dispose()
    }
  })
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
  it('routes menu targets and keybindings through programmatic commands and unloads them together', async () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const run = vi.fn()
    const activate = vi.fn(async () => {})
    const registration = registry.registerPlugin(commandPlugin(run, activate))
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
      expect(activate).not.toHaveBeenCalled()
      await Promise.all([
        commandService.execute(command, target, { view: 'detail' }),
        commandService.execute(command, { sessionId: 'two' })
      ])
      expect(activate).toHaveBeenCalledWith('onCommand:' + command)
      expect(run).toHaveBeenCalledWith(target, { view: 'detail' })
      expect(run).toHaveBeenCalledWith({ sessionId: 'two' }, undefined)
    } finally {
      registration.dispose()
    }
    expect(items()).toEqual([])
    expect(shortcut(true)).toBeUndefined()
    expect(commandService.has(command)).toBe(false)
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

  it('prevents a late activation from running a command after disable', async () => {
    const registry = new UiPluginRegistry(pluginCommandHost)
    const run = vi.fn()
    const registration = registry.registerPlugin(commandPlugin(run, async () => {}))
    const result = commandService.execute(command)
    registration.dispose()
    await expect(result).rejects.toThrow(/unloaded/)
    expect(run).not.toHaveBeenCalled()
    expect(commandService.has(command)).toBe(false)
  })

  it('rejects executable profiles and future engines even without any commands', () => {
    expect(() => parseUiManifest({ ...manifest, execution: 'trusted-worker', contributes: {} })).toThrow()
    expect(() => parseUiManifest({ ...manifest, execution: 'data', contributes: {}, engines: { cherry: 2 } })).toThrow()
  })

  it.each(['data', 'declarative', 'sandboxed-ui'])('rejects executable contributions in %s', (execution) => {
    const settings = {
      titleKey: 'settings',
      schema: [{ key: COMMAND_REPLACEMENT_SETTING, type: 'boolean', labelKey: 'replace', defaultValue: false }]
    }
    for (const contributes of [
      { settings },
      { commands: [] },
      { menus: [] },
      { submenus: [] },
      { keybindings: [] },
      { hooks: [] }
    ]) {
      expect(() => parseUiManifest({ ...manifest, execution, contributes })).toThrow()
    }
  })
})
