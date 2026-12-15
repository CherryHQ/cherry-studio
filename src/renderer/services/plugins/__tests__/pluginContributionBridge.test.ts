import i18n from 'i18next'
import { describe, expect, it, vi } from 'vitest'

import { UiPluginRegistry, getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import { commandService, keybindingService, menuRegistryService } from '@renderer/services/command'

import { pluginContributionBridge } from '../pluginContributionBridge'
import { PluginHostBridge } from '../PluginHostBridge'
import { getPluginManifestJsonSchema, loadPluginManifest, pluginThemePoint } from '../pluginManifest'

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
  it('projects menu labels and disabled reasons from the current plugin bundle on each open', async () => {
    const ns = getPluginI18nNamespace(manifest.id)
    const originalLanguage = i18n.language
    const menu = pluginContributionBridge.menu(manifest.id, 'topic.context', {
      type: 'command',
      command: 'show',
      label: 'show',
      precondition: 'ready',
      disabledReason: 'busy'
    })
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
    const registry = new UiPluginRegistry(pluginContributionBridge)
    const install = (id: string) =>
      registry.registerPlugin(
        loadPluginManifest({
          ...manifest,
          id,
          execution: 'declarative',
          contributes: {
            themes: [{ id: 'dark', label: 'Dark', colors: { text: '#ffffff' } }],
            workspaceOptions: [{ id: 'picker', provisionerId: 'fixture', schema: { fields: [] } }]
          }
        })
      )
    const first = install('fixture.one')
    const second = install('fixture.two')
    first.dispose()
    expect(registry.getExtensions(pluginThemePoint)).toMatchObject([
      { contribution: { id: 'plugin.fixture.two.dark' } }
    ])
    expect(registry.getSlotEntries(agentWorkspaceProvisionerOptionsSlot)).toMatchObject([
      { contribution: { id: 'plugin.fixture.two.picker', provisionerId: 'fixture' } }
    ])
    second.dispose()
  })

  it('accepts assistant message menu entries from a trusted manifest', () => {
    const registry = new UiPluginRegistry(pluginContributionBridge)
    const source = {
      ...manifest,
      contributes: {
        ...manifest.contributes,
        menus: [{ ...manifest.contributes.menus[0], location: 'chat.message.context' }]
      }
    }
    const registration = registry.registerPlugin(loadPluginManifest(source, vi.fn()))
    try {
      expect(
        menuRegistryService.resolve('chat.message.context', { messageId: 'a' }, { selected: true }).items
      ).toMatchObject([{ command }])
    } finally {
      registration.dispose()
    }
  })
  it('rejects direct execution escalation and malformed menu suffixes', () => {
    const registry = new UiPluginRegistry(pluginContributionBridge)
    const setup = vi.fn()
    for (const execution of ['data', 'sandboxed-ui', 'declarative', 'trusted-worker'] as const) {
      expect(() => registry.registerPlugin({ execution, id: 'fixture.direct', setup })).toThrow()
    }
    expect(setup).not.toHaveBeenCalled()
    for (const suffix of ['', 'other.item', 'invalid suffix', 'x'.repeat(129)]) {
      expect(() =>
        pluginContributionBridge.menu('fixture', `plugin.fixture.${suffix}`, {
          type: 'command',
          command: 'show',
          label: 'show'
        })
      ).toThrow()
    }
  })
  it('routes menu targets and keybindings through one lazy activation, then unloads all three', async () => {
    const registry = new UiPluginRegistry(pluginContributionBridge)
    const run = vi.fn(async () => {})
    const dispose = vi.fn()
    const activate = vi.fn(async () => ({ run, dispose }))
    const registration = registry.registerPlugin(loadPluginManifest(manifest, activate))
    const target = { sessionId: 'one' }
    const items = () => menuRegistryService.resolve('agent.session.context', target, { selected: true }).items
    const shortcut = (ready: boolean) =>
      keybindingService.resolve(['CommandOrControl', 'U'], { ready, selected: true }, (id) => commandService.has(id))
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
  it('prevents a late activation from installing a handler after disable', async () => {
    const registry = new UiPluginRegistry(pluginContributionBridge)
    const run = vi.fn()
    const dispose = vi.fn()
    const registration = registry.registerPlugin(loadPluginManifest(manifest, async () => ({ run, dispose })))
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
      expect(() => loadPluginManifest({ ...manifest, execution })).toThrow()
    expect(() =>
      loadPluginManifest({ ...manifest, engines: { cherry: 2 } }, async () => ({ run: vi.fn(), dispose: vi.fn() }))
    ).toThrow()
    const options = {
      id: 'picker',
      provisionerId: 'fixture',
      schema: { fields: [{ key: 'label', label: 'Label', type: 'text' }] }
    }
    const registry = new UiPluginRegistry(pluginContributionBridge)
    const data = { ...manifest, execution: 'declarative', contributes: { workspaceOptions: [options] } }
    expect(() =>
      loadPluginManifest({ ...data, contributes: { workspaceOptions: [{ ...options, component: () => null }] } })
    ).toThrow()
    expect(() => loadPluginManifest(data, vi.fn())).toThrow()
    registry.registerPlugin(loadPluginManifest(data))
    expect(registry.getSlotEntries(agentWorkspaceProvisionerOptionsSlot)).toMatchObject([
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
