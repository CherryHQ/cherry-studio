import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionService } from '@data/services/AgentSessionService'
import { CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'

const { notifyDataApiDataChange } = vi.hoisted(() => ({ notifyDataApiDataChange: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange }))

import { createFeedbackSession } from '../createFeedbackSession'
import { BuiltinAssistantMissingError } from '../requireBuiltinAssistant'

const ASSISTANT_ID = 'assistant'

describe('createFeedbackSession', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  function insertBuiltin(role: 'assistant' | 'support', deletedAt: number | null, id?: string) {
    const agentId = id ?? (role === 'support' ? CHERRY_SUPPORT_AGENT_ID : ASSISTANT_ID)
    dbh.db
      .insert(agentTable)
      .values({
        id: agentId,
        type: 'claude-code',
        name: agentId,
        instructions: '',
        orderKey: agentId,
        deletedAt,
        configuration: { builtin_role: role }
      })
      .run()
  }

  const agents = () => dbh.db.select().from(agentTable).all()
  const sessions = () => dbh.db.select().from(agentSessionTable).all()

  it.each([
    { support: 'active', assistant: 'active', expected: CHERRY_SUPPORT_AGENT_ID },
    { support: 'active', assistant: 'archived', expected: CHERRY_SUPPORT_AGENT_ID },
    { support: 'active', assistant: 'absent', expected: CHERRY_SUPPORT_AGENT_ID },
    { support: 'archived', assistant: 'active', expected: ASSISTANT_ID },
    { support: 'absent', assistant: 'active', expected: ASSISTANT_ID }
  ])(
    'opens a new system session with $expected when Support is $support and the Assistant is $assistant',
    ({ support, assistant, expected }) => {
      if (support !== 'absent') insertBuiltin('support', support === 'archived' ? 100 : null)
      if (assistant !== 'absent') insertBuiltin('assistant', assistant === 'archived' ? 200 : null)
      const before = agents()

      const first = createFeedbackSession()
      const second = createFeedbackSession()

      expect(first).toMatchObject({ agentId: expected, name: '', workspace: { type: 'system' } })
      expect(second.agentId).toBe(expected)
      expect(second.id).not.toBe(first.id)
      expect(sessions()).toHaveLength(2)
      expect(agents()).toEqual(before)
    }
  )

  it.each([
    { support: 'archived', assistant: 'archived' },
    { support: 'archived', assistant: 'absent' },
    { support: 'absent', assistant: 'archived' },
    { support: 'absent', assistant: 'absent' }
  ])(
    'reports the missing Assistant and changes nothing when Support is $support and the Assistant is $assistant',
    ({ support, assistant }) => {
      if (support === 'archived') insertBuiltin('support', 100)
      if (assistant === 'archived') insertBuiltin('assistant', 200)
      const before = agents()

      expect(() => createFeedbackSession()).toThrow(BuiltinAssistantMissingError)

      expect(agents()).toEqual(before)
      expect(sessions()).toHaveLength(0)
      expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(0)
      expect(notifyDataApiDataChange).not.toHaveBeenCalled()
    }
  )

  it('does not open feedback with an ordinary Agent that carries a forged Support role', () => {
    insertBuiltin('support', null, 'forged-support')
    insertBuiltin('assistant', null)

    expect(createFeedbackSession().agentId).toBe(ASSISTANT_ID)
  })

  it('leaves no session or workspace behind when session creation fails', () => {
    insertBuiltin('support', null)
    const originalCreateTx = agentSessionService.createTx.bind(agentSessionService)
    vi.spyOn(agentSessionService, 'createTx').mockImplementationOnce((tx, id, dto) => {
      originalCreateTx(tx, id, dto)
      throw new Error('forced session creation failure')
    })

    expect(() => createFeedbackSession()).toThrow('forced session creation failure')

    expect(sessions()).toHaveLength(0)
    expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(0)
    expect(notifyDataApiDataChange).not.toHaveBeenCalled()
  })
})
