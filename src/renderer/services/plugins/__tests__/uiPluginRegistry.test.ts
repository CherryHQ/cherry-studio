import { describe, expect, it } from 'vitest'

import { MAX_PLUGIN_SETTING_KEY_LENGTH, PluginError } from '@cherrystudio/plugin-sdk'
import {
  defineExtensionPoint,
  defineSlot,
  defineUiPlugin,
  getPluginContextKey,
  getPluginI18nNamespace,
  normalizePluginLocale,
  type SlotContributionBase,
  type UiPluginContext
} from '@cherrystudio/plugin-sdk/ui'
import {
  type AgentDiffSourceContribution,
  agentDiffSourcePoint,
  type DiffFileSummary
} from '@cherrystudio/plugin-sdk/ui/agent'

import { UiPluginRegistry, type PluginI18nChangeEvent } from '../uiPluginRegistry'
describe('UiPluginRegistry', () => {
  interface DemoBadgeSlot extends SlotContributionBase {
    readonly label: string
  }

  const demoHeaderSlot = defineSlot<DemoBadgeSlot>('demo.header')

  it('orders slots deterministically via typed SlotToken, cleans up on disable, and rolls back failed setup', () => {
    const registry = new UiPluginRegistry()

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.alpha',
        setup(ctx) {
          ctx.slots.register(demoHeaderSlot, { id: 'alpha.badge', order: 20, label: 'Alpha' })
          ctx.settings.register({ titleKey: 'alpha.title' })
        }
      })
    )
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.beta',
        setup(ctx) {
          ctx.slots.register(demoHeaderSlot, { id: 'beta.badge', order: 10, label: 'Beta' })
        }
      })
    )

    expect(registry.getExtensions(demoHeaderSlot).map((e) => e.contribution.id)).toEqual(['beta.badge', 'alpha.badge'])
    expect(registry.getSettingsPage('fixture.alpha')?.contribution.titleKey).toBe('alpha.title')

    registry.disablePlugin('fixture.alpha')
    expect(registry.getExtensions(demoHeaderSlot).map((e) => e.contribution.id)).toEqual(['beta.badge'])
    expect(registry.getSettingsPage('fixture.alpha')).toBeUndefined()

    expect(() =>
      registry.registerPlugin(
        defineUiPlugin({
          id: 'fixture.broken',
          setup(ctx) {
            ctx.slots.register(demoHeaderSlot, { id: 'broken.badge', label: 'Broken' })
            throw new Error('setup boom')
          }
        })
      )
    ).toThrow('setup boom')
    expect(registry.getExtensions(demoHeaderSlot).map((e) => e.contribution.id)).toEqual(['beta.badge'])
    expect(registry.isEnabled('fixture.broken')).toBe(false)
  })

  it('reports failing observers without losing activation or cleanup handles', () => {
    const registry = new UiPluginRegistry()

    const fail = () => {
      throw new Error('broken observer')
    }
    registry.subscribe(fail)
    registry.onI18nChange(fail)
    const seen: boolean[] = []
    registry.subscribe(() => seen.push(registry.isEnabled('fixture.observer')))
    const mod = defineUiPlugin({
      id: 'fixture.observer',
      i18n: { resources: { en: { title: 'Title' } } },
      setup() {}
    })
    registry.registerPlugin(mod).dispose()
    expect(seen).toEqual([true, false])

    registry.registerPlugin(mod).dispose()
  })

  it('normalizes plugin locales, scopes context keys, and emits dispose events when plugins disable', () => {
    expect(normalizePluginLocale('en-us')).toBe('en-US')
    expect(normalizePluginLocale('zh_CN')).toBe('zh-CN')
    expect(normalizePluginLocale('zh')).toBe('zh-CN')
    expect(normalizePluginLocale('ja-jp')).toBe('ja-JP')
    expect(getPluginI18nNamespace('fixture.alpha')).toBe('plugin:fixture.alpha')
    expect(getPluginContextKey('fixture.alpha', 'ready')).toBe('plugin.fixture.alpha.ready')

    const registry = new UiPluginRegistry()
    const events: PluginI18nChangeEvent[] = []
    registry.onI18nChange((event) => events.push(event))

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.alpha',
        setup(ctx) {
          ctx.i18n.registerResources({ 'en-us': { 'panel.title': 'Demo' } })
          ctx.i18n.registerLoaders({ 'zh-cn': async () => ({ 'panel.title': '示例' }) })
        }
      })
    )

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'sync',
      pluginId: 'fixture.alpha',
      resources: { 'en-US': { 'panel.title': 'Demo' } },
      loaders: { 'zh-CN': expect.any(Function) }
    })

    registry.disablePlugin('fixture.alpha')
    expect(events.some((event) => event.type === 'dispose' && event.pluginId === 'fixture.alpha')).toBe(true)

    expect(() =>
      registry.registerPlugin(
        defineUiPlugin({
          id: 'bad:plugin..id',
          setup() {}
        })
      )
    ).toThrowError(PluginError)
  })

  it('retains static settings and i18n metadata while disabled, rolls back only setup i18n additions, and removes static metadata on unregister', () => {
    const registry = new UiPluginRegistry()
    const events: PluginI18nChangeEvent[] = []
    registry.onI18nChange((event) => events.push(event))

    const reg = registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.static',
        i18n: {
          resources: { 'en-us': { 'plugin.title': 'Static Plugin' } }
        },
        settings: {
          titleKey: 'plugin.title',
          schema: [{ key: 'flag', type: 'boolean', labelKey: 'plugin.title', defaultValue: true }]
        },
        setup(ctx) {
          ctx.slots.register(demoHeaderSlot, { id: 'static.badge', label: 'Badge' })
          ctx.i18n.registerResources({
            'en-us': { 'panel.dynamic': 'Dynamic Value' },
            'fr-fr': { 'panel.dynamic': 'Valeur Dynamique' }
          })
          ctx.i18n.registerLoaders({ 'zh-cn': async () => ({ 'panel.dynamic': '动态值' }) })
        }
      })
    )

    expect(registry.getSettingsPage('fixture.static')?.contribution.titleKey).toBe('plugin.title')
    expect(registry.getExtensions(demoHeaderSlot).map((e) => e.contribution.id)).toEqual(['static.badge'])

    const eventsBeforeDisable = events.length
    registry.disablePlugin('fixture.static')
    expect(registry.getExtensions(demoHeaderSlot)).toEqual([])
    expect(registry.getSettingsPage('fixture.static')?.contribution.titleKey).toBe('plugin.title')
    expect(events.slice(eventsBeforeDisable).some((event) => event.type === 'dispose')).toBe(false)
    expect(events.at(-1)).toEqual({
      type: 'sync',
      pluginId: 'fixture.static',
      resources: { 'en-US': { 'plugin.title': 'Static Plugin' } },
      loaders: {}
    })

    reg.dispose()
    expect(registry.getSettingsPage('fixture.static')).toBeUndefined()
    expect(events.at(-1)).toEqual({ type: 'dispose', pluginId: 'fixture.static' })
  })
})

describe('agentDiffSourcePoint', () => {
  const sampleFile: DiffFileSummary = {
    path: 'src/index.ts',
    previousPath: null,
    kind: 'modified',
    additions: 3,
    deletions: 1,
    binary: false
  }

  it('orders agentDiffSourcePoint entries deterministically and removes them when the plugin disables', async () => {
    const registry = new UiPluginRegistry()
    const makeSource = (id: string, order: number): AgentDiffSourceContribution => ({
      id,
      order,
      listScopes: () => [{ id: `${id}:workspace`, kind: 'workspace', label: `${id} changes` }],
      listFiles: async () => [sampleFile],
      loadFileDiff: async () => ({
        format: 'hunks',
        path: sampleFile.path,
        previousPath: null,
        kind: 'modified',
        binary: false,
        hunks: [{ oldString: 'a', newString: 'b' }],
        truncated: false
      })
    })

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.second',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, makeSource('second', 20))
        }
      })
    )
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.first',
        setup(ctx) {
          ctx.contribute(agentDiffSourcePoint, makeSource('first', 10))
        }
      })
    )

    const entries = registry.getExtensions(agentDiffSourcePoint)
    expect(entries.map((entry) => entry.contribution.id)).toEqual(['first', 'second'])

    const files = await entries[0].contribution.listFiles(
      { scope: { sessionId: 's1', workspaceId: 'w1', workspacePath: '/tmp/ws', isStreaming: false } },
      'first:workspace'
    )
    expect(files).toEqual([sampleFile])

    registry.disablePlugin('fixture.first')
    expect(registry.getExtensions(agentDiffSourcePoint).map((entry) => entry.contribution.id)).toEqual(['second'])
  })
})
it('isolates atom lifetimes and migrates values by version', async () => {
  const registry = new UiPluginRegistry()
  let context!: UiPluginContext
  registry.registerPlugin(
    defineUiPlugin({
      id: 'fixture.atom',
      setup(ctx) {
        context = ctx
      }
    })
  )
  const atom = context.atom('current', 1)
  await atom.set(2)
  const migrated = context.atom('current', 0, { version: 2, migrate: (value, version) => Number(value) + version })
  expect(await migrated.get()).toBe(3)
  registry.disablePlugin('fixture.atom')
  await expect(atom.set(5)).rejects.toThrow(/disabled/)
  registry.enablePlugin('fixture.atom')
  expect(await context.atom('current', 1).get()).toBe(1)
})

it('releases static registrations even when an activation cleanup throws', () => {
  const registry = new UiPluginRegistry()
  const id = 'fixture.cleanup'
  const settings = { titleKey: 'name', schema: [] }
  const module = defineUiPlugin({
    id,
    settings,
    setup(ctx) {
      ctx.onDispose(() => {
        throw new Error('cleanup failed')
      })
    }
  })
  const handle = registry.registerPlugin(module)
  expect(() => handle.dispose()).toThrow('cleanup failed')
  expect(registry.isRegistered(id)).toBe(false)
  expect(registry.getSettingsPage(id)).toBeUndefined()
  const next = registry.registerPlugin(defineUiPlugin({ id, settings, setup() {} }))
  handle.dispose()
  expect(registry.isRegistered(id)).toBe(true)
  next.dispose()
})

it('rejects invalid setting keys before publishing a settings page', () => {
  const registry = new UiPluginRegistry()
  for (const badKey of ['__proto__', 'k'.repeat(MAX_PLUGIN_SETTING_KEY_LENGTH + 1)]) {
    expect(() =>
      registry.registerPlugin(
        defineUiPlugin({
          id: `fixture.bad.${badKey === '__proto__' ? 'proto' : 'long'}`,
          settings: {
            titleKey: 'plugin.title',
            schema: [{ key: badKey, type: 'boolean', labelKey: 'plugin.title', defaultValue: false }]
          },
          setup() {}
        })
      )
    ).toThrowError(PluginError)
  }
})

it('bounds extensions per plugin and recovers capacity when a handle is released', () => {
  const registry = new UiPluginRegistry()
  const point = defineExtensionPoint<string>('fixture.source', { maxPerPlugin: 1 })
  let ctx!: UiPluginContext
  registry.registerPlugin(
    defineUiPlugin({
      id: 'fixture.alpha',
      setup(context) {
        ctx = context
      }
    })
  )
  const first = ctx.contribute(point, 'a')
  expect(() => ctx.contribute(point, 'b')).toThrow(/quota/)
  registry.registerPlugin(
    defineUiPlugin({
      id: 'fixture.beta',
      setup(context) {
        context.contribute(point, 'c')
      }
    })
  )
  first.dispose()
  first.dispose()
  ctx.contribute(point, 'd')
  expect(registry.getExtensions(point).map((e) => e.contribution)).toEqual(['c', 'd'])
})
