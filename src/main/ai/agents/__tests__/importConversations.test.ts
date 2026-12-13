import '@data/services/AgentGlobalSkillService'
import '@data/services/AgentSessionMessageService'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'

import { importConversations } from '../importConversations'

describe('importConversations', () => {
  const dbh = setupTestDatabase()
  let tempRoot: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'cherry-import-conversations-'))
    const defaultGetPath = vi.mocked(application.getPath).getMockImplementation()
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
      if (key === 'feature.agents.data') return filename ? join(tempRoot, filename) : tempRoot
      return defaultGetPath ? defaultGetPath(key, filename) : `/mock/${key}`
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('atomically creates a chat-mode agent, system-workspace sessions, branched messages, searchableText, and snapshots', async () => {
    const result = await importConversations({
      agent: { name: 'ChatGPT Import', emoji: '💬' },
      conversations: [
        {
          name: 'Branched Chat',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastActivityAt: '2026-01-01T00:05:00.000Z',
          activeSourceId: 'a2b',
          messages: [
            {
              sourceId: 'u1',
              role: 'user',
              parts: [{ type: 'text', text: 'First question' }],
              createdAt: '2026-01-01T00:00:01.000Z'
            },
            {
              sourceId: 'a1',
              parentSourceId: 'u1',
              role: 'assistant',
              parts: [{ type: 'text', text: 'First answer' }],
              createdAt: '2026-01-01T00:00:02.000Z',
              model: { id: 'gpt-5', provider: 'openai', name: 'GPT-5' }
            },
            {
              sourceId: 'u2a',
              parentSourceId: 'a1',
              role: 'user',
              parts: [{ type: 'text', text: 'Branch alpha follow-up' }],
              createdAt: '2026-01-01T00:01:00.000Z'
            },
            {
              sourceId: 'a2a',
              parentSourceId: 'u2a',
              role: 'assistant',
              parts: [{ type: 'text', text: 'Branch alpha reply' }],
              createdAt: '2026-01-01T00:01:01.000Z'
            },
            {
              sourceId: 'u2b',
              parentSourceId: 'a1',
              role: 'user',
              parts: [{ type: 'text', text: 'Branch beta follow-up' }],
              createdAt: '2026-01-01T00:02:00.000Z'
            },
            {
              sourceId: 'a2b',
              parentSourceId: 'u2b',
              role: 'assistant',
              parts: [{ type: 'text', text: 'Branch beta reply' }],
              createdAt: '2026-01-01T00:02:01.000Z'
            }
          ]
        }
      ]
    })

    expect(result.sessionIds).toHaveLength(1)
    expect(result.messagesCount).toBe(6)

    const agent = agentService.getAgent(result.agent.id)
    expect(agent).toMatchObject({
      id: result.agent.id,
      type: 'pi-durable',
      name: 'ChatGPT Import',
      model: null,
      configuration: { prompt_mode: 'instructions-only', avatar: '💬' }
    })
    expect(existsSync(join(tempRoot, result.agent.id))).toBe(true)

    const sessionId = result.sessionIds[0]
    const session = agentSessionService.getConversationById(sessionId)
    expect(session).toMatchObject({
      id: sessionId,
      agentId: result.agent.id,
      name: 'Branched Chat',
      isNameManuallyEdited: true,
      lastActivityAt: '2026-01-01T00:05:00.000Z',
      workspace: { type: 'system' }
    })

    const listed = agentSessionMessageService.listSessionMessages(sessionId, { limit: 50 })
    const byText = new Map(
      listed.items.map((msg) => {
        const textPart = msg.data.parts?.find((part) => part.type === 'text')
        return [textPart && 'text' in textPart ? textPart.text : '', msg]
      })
    )
    expect(listed.items.map((msg) => msg.data.parts?.find((part) => part.type === 'text'))).toEqual([
      { type: 'text', text: 'Branch beta reply' },
      { type: 'text', text: 'Branch beta follow-up' },
      { type: 'text', text: 'First answer' },
      { type: 'text', text: 'First question' }
    ])
    expect(byText.get('First answer')?.messageSnapshot).toEqual({
      id: result.agent.id,
      name: 'ChatGPT Import',
      emoji: '💬',
      model: { id: 'gpt-5', provider: 'openai', name: 'GPT-5' }
    })
    expect(byText.get('First answer')?.searchableText).toBe('First answer')

    const betaBranch = byText.get('Branch beta follow-up')!
    expect(betaBranch.siblingsGroupId).toBeGreaterThan(0)
    expect(betaBranch.siblings).toHaveLength(2)

    const alphaSiblingId = betaBranch.siblings!.find((id) => id !== betaBranch.id)!
    agentSessionMessageService.selectBranch(sessionId, alphaSiblingId)
    const afterSwitch = agentSessionMessageService.listSessionMessages(sessionId, { limit: 50 })
    expect(afterSwitch.items.map((msg) => msg.data.parts?.find((part) => part.type === 'text'))).toEqual([
      { type: 'text', text: 'Branch alpha reply' },
      { type: 'text', text: 'Branch alpha follow-up' },
      { type: 'text', text: 'First answer' },
      { type: 'text', text: 'First question' }
    ])
  })

  it('rolls back all SQLite rows and removes the agent directory when a conversation fails validation', async () => {
    await expect(
      importConversations({
        agent: { name: 'Rollback Import', emoji: '💬' },
        conversations: [
          {
            name: 'Valid conversation',
            messages: [{ sourceId: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }]
          },
          {
            name: 'Broken conversation',
            messages: [
              {
                sourceId: 'orphan',
                parentSourceId: 'missing-parent',
                role: 'user',
                parts: [{ type: 'text', text: 'orphan' }]
              }
            ]
          }
        ]
      })
    ).rejects.toThrow('Unable to resolve imported message parents for conversation "Broken conversation"')

    expect(dbh.db.select().from(agentTable).all()).toEqual([])
    expect(dbh.db.select().from(agentSessionTable).all()).toEqual([])
    expect(dbh.db.select().from(agentWorkspaceTable).all()).toEqual([])
    expect(dbh.db.select().from(agentSessionMessageTable).all()).toEqual([])
    expect(readdirSync(tempRoot)).toEqual([])
  })
})
