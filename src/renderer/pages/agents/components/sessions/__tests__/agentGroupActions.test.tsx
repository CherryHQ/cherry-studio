import type { TFunction } from 'i18next'
import { describe, expect, it, vi } from 'vitest'

import { type AgentGroupActionContext, executeAgentGroupAction, resolveAgentGroupActions } from '../agentGroupActions'

function makeContext(deleteSessionsOnly = false): AgentGroupActionContext {
  return {
    agentId: 'agent-a',
    isLocalAgent: false,
    assistantIconType: 'emoji',
    deleteSessionsOnly,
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

// Prevent hiding the batch action on regular Agents or exposing Agent archive on protected ones.
describe('Agent group archive actions', () => {
  it.each([false, true])('resolves archive actions with protected=%s', (deleteSessionsOnly) => {
    const context = makeContext(deleteSessionsOnly)
    expect(resolveAgentGroupActions(context).some((action) => action.id === 'agent-group.import-deepseek')).toBe(false)
    expect(
      resolveAgentGroupActions(context)
        .filter((action) => action.group === 'danger')
        .map((action) => action.id)
    ).toEqual(
      deleteSessionsOnly
        ? ['agent-group.archive-sessions']
        : ['agent-group.archive-sessions', 'agent-group.archive-agent']
    )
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
