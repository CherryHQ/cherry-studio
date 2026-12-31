import { describe, expect, it } from 'vitest'

import { compareConversationListItems } from '../conversationListSort'
import { type SessionListItem, sortSessionsForDisplayGroups } from '../sessionListHelpers'

const workspace = {
  id: 'workspace-1',
  name: 'Workspace 1',
  path: '/tmp/workspace-1',
  type: 'system' as const,
  orderKey: 'a0',
  createdAt: '2026-11-01T01:00:00Z',
  updatedAt: '2026-11-01T01:00:00Z'
}

const rows: SessionListItem[] = [
  {
    id: 'old',
    agentId: 'agent',
    name: 'Z',
    isNameManuallyEdited: false,
    workspaceId: workspace.id,
    workspace,
    orderKey: 'a0',
    createdAt: '2026-11-01T01:00:00Z',
    lastActivityAt: '2026-11-18T01:00:00Z',
    updatedAt: '2026-11-18T01:00:00Z'
  },
  {
    id: 'new',
    agentId: 'agent',
    name: 'A',
    isNameManuallyEdited: false,
    workspaceId: workspace.id,
    workspace,
    orderKey: 'a1',
    createdAt: '2026-11-02T01:00:00Z',
    lastActivityAt: '2026-11-18T02:00:00Z',
    updatedAt: '2026-11-18T02:00:00Z'
  }
]

describe('independent conversation sorting', () => {
  it('sorts names naturally with the requested locale inside display groups', () => {
    const input = [
      { ...rows[0], name: 'ä10' },
      { ...rows[1], name: 'a2' }
    ]
    expect(
      sortSessionsForDisplayGroups(input, {
        mode: 'agent',
        sort: { by: 'name', direction: 'asc' },
        sortLocale: 'de-DE'
      }).map((row) => row.id)
    ).toEqual(['new', 'old'])
  })

  it('keeps custom order after activity and recovers it after automatic sorting', () => {
    const manual = compareConversationListItems({ by: 'orderKey' })
    const recent = compareConversationListItems({ by: 'lastActivityAt', direction: 'desc' })
    const input = rows.map((row) => ({ ...row }))
    expect(input.toSorted(recent).map((row) => row.id)).toEqual(['new', 'old'])
    input[0].lastActivityAt = '2026-11-18T03:00:00Z'
    expect(input.toSorted(recent).map((row) => row.id)).toEqual(['old', 'new'])
    expect(input.toSorted(manual).map((row) => row.id)).toEqual(['old', 'new'])
    expect(input.map((row) => row.orderKey)).toEqual(['a0', 'a1'])
  })

  it('applies the selected rule inside time and owner groups', () => {
    const now = '2026-11-18T12:00:00Z'
    for (const mode of ['time', 'agent'] as const) {
      expect(
        sortSessionsForDisplayGroups(rows, { mode, now, sort: { by: 'name', direction: 'asc' } }).map((row) => row.id)
      ).toEqual(['new', 'old'])
      expect(sortSessionsForDisplayGroups(rows, { mode, now, sort: { by: 'orderKey' } }).map((row) => row.id)).toEqual([
        'old',
        'new'
      ])
    }
  })
})
