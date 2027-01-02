import { createMockPreferenceService } from '@test-mocks/renderer/PreferenceService'
import { isEqual } from 'es-toolkit/compat'
import { describe, expect, it, vi } from 'vitest'

import { createSidebarShortcutId, type SidebarShortcutItem } from '@shared/data/preference/preferenceTypes'

import { createSidebarShortcutTarget } from '../../utils/sidebar'
import { SidebarShortcutService } from '../SidebarShortcutService'

function createClient(initial: SidebarShortcutItem[] = []) {
  let current = initial
  const set = vi.fn(async (_key: string, value: SidebarShortcutItem[]) => {
    current = value
  })
  const save = vi.fn(async (expected: unknown, next: SidebarShortcutItem[]) => {
    if (!isEqual(expected, current)) return { applied: false as const, current }
    await set('ui.sidebar_shortcut', next)
    return { applied: true as const }
  })
  return {
    client: { get: vi.fn(async () => current) } as never,
    current: () => current,
    save,
    set
  }
}

function createService(preferences: ReturnType<typeof createMockPreferenceService>) {
  return new SidebarShortcutService(preferences, async (expected, next) => {
    const current = await preferences.get('ui.sidebar_shortcut')
    if (!isEqual(current, expected)) return { applied: false, current }
    await preferences.set('ui.sidebar_shortcut', next)
    return { applied: true }
  })
}

describe('SidebarShortcutService', () => {
  it('writes shortcuts without reading or changing legacy favorites', async () => {
    const legacy = [{ type: 'app', id: 'translate' }]
    const preferences = createMockPreferenceService({
      'ui.sidebar.favorites': legacy,
      'ui.sidebar_shortcut': []
    })
    const service = createService(preferences)
    const target = createSidebarShortcutTarget('core.agent', 'agent-1')

    await service.setPinned(target, true)

    expect(preferences.getCachedValue('ui.sidebar_shortcut')).toEqual([
      { type: 'shortcut', id: createSidebarShortcutId(target), target }
    ])
    expect(preferences.getCachedValue('ui.sidebar.favorites')).toEqual(legacy)
  })

  it('keeps repeated stale add intents pinned and repeated remove intents unpinned', async () => {
    const harness = createClient()
    const service = new SidebarShortcutService(harness.client, harness.save)
    const target = createSidebarShortcutTarget('core.agent', 'agent-1')
    await Promise.all([service.setPinned(target, true, 'Agent'), service.setPinned(target, true, 'Agent')])
    expect(harness.current()).toEqual([
      { type: 'shortcut', id: createSidebarShortcutId(target), target, fallbackLabel: 'Agent' }
    ])
    await Promise.all([service.setPinned(target, false), service.setPinned(target, false)])
    expect(harness.current()).toEqual([])
  })
  it('serializes concurrent semantic mutations against the latest preference value', async () => {
    const harness = createClient()
    const service = new SidebarShortcutService(harness.client, harness.save)
    const agent = createSidebarShortcutTarget('core.agent', 'agent-1')
    const assistant = createSidebarShortcutTarget('core.assistant', 'assistant-1')

    await Promise.all([service.setPinned(agent, true, 'Agent'), service.setPinned(assistant, true, 'Assistant')])

    expect(harness.current().map((item) => item.id)).toEqual([
      createSidebarShortcutId(agent),
      createSidebarShortcutId(assistant)
    ])
  })

  it('persists an empty sidebar when the final built-in app is removed', async () => {
    const app = createSidebarShortcutTarget('core.app', 'assistants')
    const initial = [
      { type: 'shortcut', id: createSidebarShortcutId(app), target: app }
    ] satisfies SidebarShortcutItem[]
    const preferences = createMockPreferenceService({ 'ui.sidebar_shortcut': initial })
    const service = createService(preferences)

    await service.remove(app)

    expect(preferences.getCachedValue('ui.sidebar_shortcut')).toEqual([])
  })

  it('rejects a failed mutation without blocking the next queued mutation', async () => {
    const harness = createClient()
    harness.set.mockRejectedValueOnce(new Error('write failed'))
    const service = new SidebarShortcutService(harness.client, harness.save)
    const failed = service.setPinned(createSidebarShortcutTarget('core.agent', 'agent-1'), true)
    const nextTarget = createSidebarShortcutTarget('core.assistant', 'assistant-1')
    const next = service.setPinned(nextTarget, true)

    await expect(failed).rejects.toThrow('write failed')
    await expect(next).resolves.toBeUndefined()
    expect(harness.current().some((item) => item.id === createSidebarShortcutId(nextTarget))).toBe(true)
  })

  it('keeps a synced app pin when a local pin was calculated from an older sidebar', async () => {
    const harness = createClient()
    const app = createSidebarShortcutTarget('core.app', 'translate')
    const agent = createSidebarShortcutTarget('core.agent', 'local-agent')
    const synced = { type: 'shortcut' as const, id: createSidebarShortcutId(app), target: app }
    harness.save.mockImplementationOnce(async () => {
      await harness.set('ui.sidebar_shortcut', [synced])
      return { applied: false, current: [synced] }
    })

    const service = new SidebarShortcutService(harness.client, harness.save)
    await service.setPinned(agent, true)
    expect(harness.current()).toEqual([synced, { type: 'shortcut', id: createSidebarShortcutId(agent), target: agent }])
  })

  it('marks storage normalization as distinct from a user pinning an app', async () => {
    const harness = createClient()
    const service = new SidebarShortcutService(harness.client, harness.save)
    await service.normalize()

    expect(harness.save).toHaveBeenCalledWith([], [], true)
  })
})
