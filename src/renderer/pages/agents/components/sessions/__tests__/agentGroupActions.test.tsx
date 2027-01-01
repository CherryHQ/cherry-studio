import type { TFunction } from 'i18next'
import { describe, expect, it, vi } from 'vitest'

import { type AgentGroupActionContext, resolveAgentGroupActions } from '../agentGroupActions'

describe('Agent group archive actions', () => {
  it('resolves both session and agent archive actions in the danger group', () => {
    const context: AgentGroupActionContext = {
      agentId: 'agent-a',
      isLocalAgent: false,
      assistantIconType: 'emoji',
      onArchiveSessions: vi.fn(),
      onDeleteAgent: vi.fn(),
      onEdit: vi.fn(),
      onSetAgentIconType: vi.fn(),
      onTogglePin: vi.fn(),
      onToggleSidebar: vi.fn(),
      pinned: false,
      sidebarPinned: false,
      t: ((key: string) => key) as TFunction
    }
    expect(resolveAgentGroupActions(context).some((action) => action.id === 'agent-group.import-deepseek')).toBe(false)
    expect(
      resolveAgentGroupActions(context)
        .filter((action) => action.group === 'danger')
        .map((action) => action.id)
    ).toEqual(['agent-group.archive-sessions', 'agent-group.archive-agent'])
  })
})
