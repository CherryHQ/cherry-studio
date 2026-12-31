import { describe, expect, it } from 'vitest'

import { createSidebarShortcutId, type SidebarShortcutItem } from '@shared/data/preference/preferenceTypes'

import {
  addSidebarShortcut,
  createSidebarShortcutTarget,
  getSidebarDefaultLandingUrl,
  getOrderedLaunchpadApps,
  getSidebarShortcutResourceIds,
  getVisibleSidebarShortcutItems,
  normalizeSidebarShortcutItems,
  removeSidebarShortcut,
  reorderSidebarShortcuts,
  resolveSidebarActiveItem
} from '../sidebar'

const shortcut = (providerId: string, resourceId: string, activationId?: string): SidebarShortcutItem => {
  const target = createSidebarShortcutTarget(providerId, resourceId, activationId)
  return { type: 'shortcut', id: createSidebarShortcutId(target), target }
}

describe('sidebar shortcut storage transforms', () => {
  it('discards the old Launchpad preference without changing the order of saved shortcuts', () => {
    const launchpad = shortcut('core.launchpad', 'launchpad')
    const marketplace = shortcut('core.app', 'marketplace')
    const notes = shortcut('core.app', 'notes')
    const stored = [marketplace, launchpad, notes]

    expect(getVisibleSidebarShortcutItems(stored)).toEqual([marketplace, notes])
    expect(addSidebarShortcut(stored, launchpad.target)).toEqual([marketplace, notes])
  })

  it('inserts a new marketplace after paintings without resetting a saved launchpad order', () => {
    const order = getOrderedLaunchpadApps(['files', 'paintings', 'translate', 'agents'])
    expect(order.slice(0, 5)).toEqual(['files', 'paintings', 'marketplace', 'translate', 'agents'])
    expect(getOrderedLaunchpadApps(['marketplace', ...order]).slice(0, 4)).toEqual([
      'marketplace',
      'files',
      'paintings',
      'translate'
    ])
  })
  it('pins scheduled tasks directly below agents without moving existing shortcuts', () => {
    const agents = shortcut('core.app', 'agents')
    const tasks = shortcut('core.app', 'scheduled_tasks')
    const notes = shortcut('core.app', 'notes')
    const agent = shortcut('core.agent', 'agent-1')

    expect(addSidebarShortcut([agent, agents, notes], tasks.target)).toEqual([agent, agents, tasks, notes])
    expect(addSidebarShortcut([notes, tasks, agents], tasks.target)).toEqual([notes, tasks, agents])
    expect(addSidebarShortcut([agent, notes], tasks.target)).toEqual([agent, notes, tasks])
  })

  it('keeps Chat (assistants) and Work (agents) sidebar apps distinct while canonicalizing entity shortcuts', () => {
    const chatApp = shortcut('core.app', 'assistants')
    const workApp = shortcut('core.app', 'agents')
    const legacyAssistant = shortcut('core.assistant', 'a-1')
    const unifiedAgent = shortcut('core.agent', 'a-1')
    const legacyTopic = shortcut('core.topic', 't-1')
    const unifiedSession = shortcut('core.agent-session', 't-1')

    expect(normalizeSidebarShortcutItems([chatApp, workApp, legacyAssistant, legacyTopic])).toEqual([
      chatApp,
      workApp,
      unifiedAgent,
      unifiedSession
    ])

    expect(resolveSidebarActiveItem('/app/chat')).toBe('assistants')
    expect(resolveSidebarActiveItem('/app/agents?mode=chat')).toBe('assistants')
    expect(resolveSidebarActiveItem('/app/agents?sessionId=s-1&mode=chat')).toBe('assistants')
    expect(resolveSidebarActiveItem('/app/agents?mode=work')).toBe('agents')
    expect(resolveSidebarActiveItem('/app/agents?sessionId=s-2&mode=work')).toBe('agents')
    expect(resolveSidebarActiveItem('/app/agents?sessionId=s-2')).toBe('agents')
  })

  it('preserves prototype-named future items without treating them as legacy resource types', () => {
    const future = ['constructor', 'toString', '__proto__'].map((type) => ({ type, id: `future-${type}` }))
    expect(normalizeSidebarShortcutItems(future)).toEqual(future)
    expect(getVisibleSidebarShortcutItems(future)).toEqual([])
  })
  it('migrates legacy leaves, deduplicates them, and preserves future top-level items', () => {
    const future = { type: 'group', id: 'future', children: ['x'] }
    const result = normalizeSidebarShortcutItems([
      { type: 'agent', id: 'agent-1', fallbackLabel: 'Researcher' },
      { type: 'agent', id: 'agent-1' },
      future,
      { type: 'shortcut', id: 'stale-id', target: shortcut('core.prompt', 'prompt-1').target }
    ])

    expect(result).toEqual([
      { ...shortcut('core.agent', 'agent-1'), fallbackLabel: 'Researcher' },
      future,
      shortcut('core.prompt', 'prompt-1')
    ])
    expect(getVisibleSidebarShortcutItems(result)).not.toContain(future)
  })

  it('allows different activations for one resource but rejects an exact duplicate', () => {
    const reveal = createSidebarShortcutTarget('core.prompt', 'prompt-1')
    const insert = createSidebarShortcutTarget('core.prompt', 'prompt-1', 'insert')
    const result = addSidebarShortcut(addSidebarShortcut([], reveal), insert)

    expect(result.map((item) => item.id)).toEqual([createSidebarShortcutId(reveal), createSidebarShortcutId(insert)])
    expect(addSidebarShortcut(result, reveal)).toEqual(result)
  })

  it('drops shortcuts for resources that are no longer exposed in the sidebar', () => {
    const agent = shortcut('core.agent', 'agent-1')

    expect(
      normalizeSidebarShortcutItems([
        shortcut('core.skill', 'skill-1'),
        shortcut('core.mcp-server', 'server-1'),
        shortcut('core.provider', 'provider-1'),
        agent
      ])
    ).toEqual([agent])
  })

  it('removes the last built-in app and preserves other resource and future slots', () => {
    const agentsApp = shortcut('core.app', 'agents')
    const agent = shortcut('core.agent', 'agent-1')
    const session = shortcut('core.agent-session', 'session-1')
    const future = { type: 'group', id: 'future' } as unknown as SidebarShortcutItem
    const stored = [agent, future, agentsApp, session]

    expect(removeSidebarShortcut(stored, agentsApp.target)).toEqual([agent, future, session])
    expect(reorderSidebarShortcuts(stored, [session, agentsApp, agent])).toEqual([session, future, agentsApp, agent])
  })

  it('collects resource ids for one provider only', () => {
    const stored = [
      shortcut('core.agent-session', 'session-1'),
      shortcut('core.agent', 'agent-1'),
      shortcut('core.agent-session', 'session-3')
    ]

    expect(getSidebarShortcutResourceIds(stored, 'core.agent-session')).toEqual(new Set(['session-1', 'session-3']))
  })

  it('uses the first built-in app shortcut as the startup destination', () => {
    const stored = [
      shortcut('core.mini-app', 'mini-1'),
      shortcut('core.app', 'paintings'),
      shortcut('core.app', 'agents')
    ]

    expect(getSidebarDefaultLandingUrl(stored, 'openai')).toBe('/app/paintings/openai')
    expect(getSidebarDefaultLandingUrl([shortcut('core.mini-app', 'mini-1')], 'openai')).toBe('')
  })
})
