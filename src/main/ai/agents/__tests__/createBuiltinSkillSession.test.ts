import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSkillTable } from '@data/db/schemas/agentSkill'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionService } from '@data/services/AgentSessionService'

const mocks = vi.hoisted(() => ({ notifyDataApiDataChange: vi.fn() }))

vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: mocks.notifyDataApiDataChange }))

import { createBuiltinSkillSession } from '../createBuiltinSkillSession'
import { BuiltinAssistantMissingError } from '../requireBuiltinAssistant'

describe('createBuiltinSkillSession', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  function insertAssistant(deletedAt: number | null = null) {
    dbh.db
      .insert(agentTable)
      .values({
        id: 'assistant',
        type: 'claude-code',
        name: 'Cherry Assistant',
        instructions: '',
        orderKey: 'a0',
        deletedAt,
        configuration: { builtin_role: 'assistant' }
      })
      .run()
  }

  function seedSkill(isEnabled = true) {
    dbh.db
      .insert(agentGlobalSkillTable)
      .values({
        id: 'skill-1',
        name: 'Writer',
        folderName: 'writer',
        source: 'local',
        contentHash: 'hash',
        isEnabled
      })
      .run()
  }

  it('enables the target Skill on the active Assistant and creates one system session', () => {
    insertAssistant()
    seedSkill()

    const session = createBuiltinSkillSession('skill-1')

    expect(session).toMatchObject({ agentId: 'assistant', name: '', workspace: { type: 'system' } })
    expect(dbh.db.select().from(agentTable).all()).toHaveLength(1)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(1)
    expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(1)
    expect(dbh.db.select().from(agentSkillTable).all()).toEqual([
      expect.objectContaining({ agentId: session.agentId, skillId: 'skill-1', isEnabled: true })
    ])
    expect(mocks.notifyDataApiDataChange).toHaveBeenCalledWith([
      { endpoint: '/skills', kind: 'membership', dimension: 'agentId', entityIds: ['skill-1'] }
    ])
    expect(mocks.notifyDataApiDataChange).toHaveBeenCalledWith(
      expect.arrayContaining([
        { endpoint: '/agent-sessions', kind: 'membership', entityIds: [session.id] },
        { endpoint: '/agent-sessions/:sessionId', entityIds: [session.id] }
      ])
    )
  })

  it.each([
    ['is archived', () => insertAssistant(100)],
    ['does not exist', () => {}]
  ])('reports the missing Assistant and changes nothing when it %s', (_name, arrange) => {
    arrange()
    seedSkill()
    const before = dbh.db.select().from(agentTable).all()

    expect(() => createBuiltinSkillSession('skill-1')).toThrow(BuiltinAssistantMissingError)

    expect(dbh.db.select().from(agentTable).all()).toEqual(before)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(0)
    expect(dbh.db.select().from(agentSkillTable).all()).toHaveLength(0)
    expect(mocks.notifyDataApiDataChange).not.toHaveBeenCalled()
  })

  // Offering to add the Assistant back would not make a disabled Skill usable.
  it('reports a disabled Skill rather than the missing Assistant', () => {
    seedSkill(false)

    expect(() => createBuiltinSkillSession('skill-1')).toThrow('globally disabled')

    expect(dbh.db.select().from(agentTable).all()).toHaveLength(0)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(0)
    expect(dbh.db.select().from(agentSkillTable).all()).toHaveLength(0)
    expect(mocks.notifyDataApiDataChange).not.toHaveBeenCalled()
  })

  it('rolls back the association, workspace, and Session before publishing when Session creation fails', () => {
    insertAssistant()
    seedSkill()
    const originalCreateTx = agentSessionService.createTx.bind(agentSessionService)
    vi.spyOn(agentSessionService, 'createTx').mockImplementationOnce((tx, id, dto) => {
      originalCreateTx(tx, id, dto)
      throw new Error('forced session creation failure')
    })

    expect(() => createBuiltinSkillSession('skill-1')).toThrow('forced session creation failure')

    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(0)
    expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(0)
    expect(dbh.db.select().from(agentSkillTable).all()).toHaveLength(0)
    expect(mocks.notifyDataApiDataChange).not.toHaveBeenCalled()
  })
})
