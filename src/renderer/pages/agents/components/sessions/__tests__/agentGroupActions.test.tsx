import type { TFunction } from 'i18next'
import { describe, expect, it, vi } from 'vitest'

import { type AgentGroupActionContext, executeAgentGroupAction, resolveAgentGroupActions } from '../agentGroupActions'

function makeContext(): AgentGroupActionContext {
  return {
    agentId: 'agent-a',
    isLocalAgent: false,
    assistantIconType: 'emoji',
    onArchiveSessions: vi.fn(),
    onConnectIm: vi.fn(),
    onDeleteAgent: vi.fn(),
    onEdit: vi.fn(),
    onSetAgentIconType: vi.fn(),
    onTogglePin: vi.fn(),
    onToggleSidebar: vi.fn(),
    pinned: false,
    sidebarPinned: false,
    t: ((key: string) => key) as TFunction
  }
}

describe('Agent group archive actions', () => {
  it('resolves both session and agent archive actions in the danger group', () => {
    const context = makeContext()
    expect(resolveAgentGroupActions(context).some((action) => action.id === 'agent-group.import-deepseek')).toBe(false)
    expect(
      resolveAgentGroupActions(context)
        .filter((action) => action.group === 'danger')
        .map((action) => action.id)
    ).toEqual(['agent-group.archive-sessions', 'agent-group.archive-agent'])
  })
})

it('opens the IM channel editor for the selected agent via the current menu dispatcher', async () => {
  const context = makeContext()
  const connect = resolveAgentGroupActions(context).find((action) => action.id === 'agent-group.connect-im')
  expect(connect).toBeDefined()
  if (!connect) throw new Error('Connect IM action missing')
  await expect(executeAgentGroupAction(connect, context)).resolves.toBe(true)
  expect(context.onConnectIm).toHaveBeenCalledExactlyOnceWith('agent-a')
  expect(context.onEdit).not.toHaveBeenCalled()
})
