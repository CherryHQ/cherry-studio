import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'

const { notifyDataApiDataChange } = vi.hoisted(() => ({ notifyDataApiDataChange: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange }))

import { createBuiltinAssistantSession } from '../createBuiltinAssistantSession'
import { BuiltinAssistantMissingError } from '../requireBuiltinAssistant'

describe('createBuiltinAssistantSession', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  function insertAssistant(id: string, deletedAt: number | null = null) {
    dbh.db
      .insert(agentTable)
      .values({
        id,
        type: 'claude-code',
        name: 'Cherry Assistant',
        instructions: '',
        orderKey: id,
        deletedAt,
        configuration: { builtin_role: 'assistant' }
      })
      .run()
  }

  it('creates a new system session on the active Assistant for every request', () => {
    insertAssistant('a0', 100)
    insertAssistant('a1')

    const first = createBuiltinAssistantSession()
    const second = createBuiltinAssistantSession()

    expect(first).toMatchObject({ agentId: 'a1', name: '', workspace: { type: 'system' } })
    expect(second.agentId).toBe('a1')
    expect(first.id).not.toBe(second.id)
    expect(dbh.db.select().from(agentTable).all()).toHaveLength(2)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(2)
  })

  it('creates the session in a requested user workspace', () => {
    insertAssistant('a0')
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace-1', name: 'Docs', path: '/tmp/docs', type: 'user', orderKey: 'a0' })
      .run()

    const session = createBuiltinAssistantSession({ type: 'user', workspaceId: 'workspace-1' })

    expect(session.workspace).toMatchObject({ type: 'user', id: 'workspace-1', path: '/tmp/docs' })
  })

  it.each([
    ['is archived', () => insertAssistant('a0', 100)],
    ['does not exist', () => {}]
  ])('reports the missing Assistant and changes nothing when it %s', (_name, arrange) => {
    arrange()
    const before = dbh.db.select().from(agentTable).all()

    expect(() => createBuiltinAssistantSession()).toThrow(BuiltinAssistantMissingError)

    expect(dbh.db.select().from(agentTable).all()).toEqual(before)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(0)
    expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(0)
    expect(notifyDataApiDataChange).not.toHaveBeenCalled()
  })

  it('creates nothing when the requested workspace no longer exists', () => {
    insertAssistant('a0')

    expect(() => createBuiltinAssistantSession({ type: 'user', workspaceId: 'gone' })).toThrow()

    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(0)
  })
})
