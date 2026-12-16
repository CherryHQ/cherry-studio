import { afterEach, describe, expect, it, vi } from 'vitest'

import { CommandService } from '../CommandService'
import { ContextKeyStore } from '../ContextKeyStore'
import { CommandContributions } from '../contributions'
import { MenuRegistryService } from '../MenuRegistryService'
import { fixtures } from './fixtures'

describe('renderer contributions', () => {
  afterEach(() => {
    vi.useRealTimers()
  })
  it('routes a shared resource to its originating view and rejects stale or unrelated commands', async () => {
    const commands = new CommandService(new CommandContributions())
    const left = vi.fn()
    const right = vi.fn()
    const target = { viewId: 'one', topicId: 'same' }
    const dispose = commands.registerView('one', left, ['topic.rename'])
    commands.registerView('two', right, ['topic.rename'])
    await commands.execute('topic.rename', target, { name: 'Renamed' })
    expect(left).toHaveBeenCalledWith('topic.rename', target, { name: 'Renamed' })
    await expect(commands.execute('topic.delete', target)).rejects.toThrow()
    dispose()
    await expect(commands.execute('topic.rename', target)).rejects.toThrow()
    expect(right).not.toHaveBeenCalled()
    expect(() => commands.registerView('bad', right, ['plugin.demo.test'])).toThrow()
  })

  it('appends unordered contributions to their group without moving that group ahead of earlier commands', () => {
    const owner = new CommandContributions()
    const fixture = fixtures(owner)
    const menus = new MenuRegistryService(owner)
    const location = 'agent.session.context'
    const command = { type: 'command' as const, command: 'x', label: 'X' }
    const remove = fixture.menu(location, { ...command, group: 'share' })
    const items = menus.resolve(location, {}, {}, [
      { ...command, group: 'edit', order: 10, label: 'Rename' },
      { ...command, group: 'share', order: 60, label: 'Share' }
    ]).items
    expect(items.map((item) => (item.type === 'separator' ? '|' : item.label))).toEqual(['Rename', '|', 'Share', 'X'])
    remove()
    expect(menus.has(location)).toBe(false)
  })

  it('observes only referenced keys, isolates row overrides and restores shadowed values', () => {
    const keys = new ContextKeyStore()
    const row = keys.createOverlay({ selected: true })
    const notify = vi.fn()
    const unsubscribe = row.subscribe(['selected', 'active'], notify)
    keys.set('selected', true)
    keys.set('unrelated', true)
    expect(notify).not.toHaveBeenCalled()
    const first = keys.register('active', true)
    const second = keys.register('active', true)
    first()
    expect(notify).toHaveBeenCalledTimes(1)
    second()
    expect(row.get('active')).toBeUndefined()
    expect(notify).toHaveBeenCalledTimes(2)
    unsubscribe()
    keys.set('active', true)
    expect(notify).toHaveBeenCalledTimes(2)
  })

  it('keeps the correct command arguments when a disabled submenu collapses and skips recursive edges', () => {
    const owner = new CommandContributions()
    const fixture = fixtures(owner)
    const menus = new MenuRegistryService(owner)
    fixture.menu('agent.session.context', {
      type: 'submenu',
      label: 'Fork',
      submenu: 'agent.session.forkTargets',
      collapseSingle: true,
      precondition: 'ready',
      disabledReason: 'Busy'
    })
    fixture.menu('agent.session.forkTargets', {
      type: 'submenu',
      label: 'Recursive',
      submenu: 'agent.session.context'
    })
    const remove = fixture.menu('agent.session.forkTargets', {
      type: 'dynamic',
      resolve: (target) => [
        {
          type: 'command',
          command: 'fork',
          label: 'Current',
          args: target.sessionId,
          when: 'visible',
          toggled: 'selected'
        }
      ]
    })
    const result = menus.resolve('agent.session.context', { sessionId: 'a' }, { visible: true, selected: true })
    expect(result.items).toMatchObject([
      { type: 'command', label: 'Fork', args: 'a', enabled: false, checked: true, disabledReason: 'Busy' }
    ])
    expect(result.keys.sort()).toEqual(['ready', 'selected', 'visible'])
    remove()
    expect(menus.resolve('agent.session.context', {}, {}).items).toEqual([])
  })

  it('skips a timed-out replacement after shared activation while allowing other invocations', async () => {
    vi.useFakeTimers()
    const owner = new CommandContributions()
    const fixture = fixtures(owner)
    const commands = new CommandService(owner)
    const original = vi.fn()
    const handler = vi.fn()
    const activation = Promise.withResolvers<void>()
    const id = 'plugin.one.open'
    fixture.command(id, handler, () => activation.promise)
    fixture.replace('app.search', id, () => true)
    const first = commands.runBuiltin('app.search', original)
    const second = commands.execute(id, { sessionId: 'other' })
    await vi.advanceTimersByTimeAsync(2000)
    await first
    expect(original).toHaveBeenCalledTimes(1)
    activation.resolve()
    await second
    expect(handler).toHaveBeenCalledExactlyOnceWith({ sessionId: 'other' }, undefined)
  })

  it('blocks transactional replacements and never duplicates a dispatched action on timeout', async () => {
    vi.useFakeTimers()
    const owner = new CommandContributions()
    const fixture = fixtures(owner)
    const commands = new CommandService(owner)
    const original = vi.fn()
    const handler = vi.fn(() => new Promise(() => {}))
    fixture.command('plugin.one.open', handler)
    for (const id of ['agent.session.fork', 'topic.delete', 'app.quit'])
      expect(() => fixture.replace(id, 'plugin.one.open', () => true)).toThrow()
    let enabled = false
    fixture.replace('app.search', 'plugin.one.open', () => enabled)
    await commands.runBuiltin('app.search', original)
    expect(original).toHaveBeenCalledTimes(1)
    enabled = true
    const completion = commands.runBuiltin('app.search', original)
    await vi.advanceTimersByTimeAsync(1999)
    expect(original).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await completion
    expect(original).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledTimes(1)
  })
  it('gives the first enabled plugin precedence and routes calls from a replacement to the original', async () => {
    const owner = new CommandContributions()
    const fixture = fixtures(owner)
    const commands = new CommandService(owner)
    const original = vi.fn()
    const second = vi.fn()
    fixture.command('plugin.one.open', () => commands.runBuiltin('app.search', original))
    fixture.command('plugin.two.open', second)
    const remove = fixture.replace('app.search', 'plugin.one.open', () => true)
    fixture.replace('app.search', 'plugin.two.open', () => true)
    await commands.runBuiltin('app.search', original)
    expect(original).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
    remove()
    await commands.runBuiltin('app.search', original)
    expect(second).toHaveBeenCalledTimes(1)
  })
})
