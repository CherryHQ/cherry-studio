import { resolve } from 'node:path'

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { personalAssistantHandlers } from '@data/api/handlers/personalAssistant'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import {
  getPaSettingsSource,
  readPaSettings,
  resolveSessionAgentSettings,
  updatePaSettings
} from '@data/services/paSettings'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { buildAgentMcpServers } from '@main/ai/runtime/agentMcpServers'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import { ErrorCode } from '@shared/data/api/errors'

describe('PA shared knowledge base authorization and inheritance', () => {
  const dbh = setupTestDatabase()
  const settings = personalAssistantHandlers['/pa/settings']

  afterEach(() => {
    MockApplicationUtils.resetServices()
  })

  function seedKnowledgeBase(id: string, name: string, orderKey: string) {
    dbh.db
      .insert(knowledgeBaseTable)
      .values({
        id,
        name,
        orderKey,
        status: 'completed',
        chunkSize: 1024,
        chunkOverlap: 200
      })
      .run()
  }

  function installKnowledgeServiceFromDb() {
    const seenScopes: Array<{ kind: 'unrestricted' } | { kind: 'restricted'; baseIds: readonly string[] }> = []
    MockApplicationUtils.setService('KnowledgeService', {
      listBasesForDiscovery: ({
        scope
      }: {
        scope: { kind: 'unrestricted' } | { kind: 'restricted'; baseIds: readonly string[] }
      }) => {
        seenScopes.push(scope)
        const all = dbh.db.select().from(knowledgeBaseTable).all()
        const filtered = scope.kind === 'restricted' ? all.filter((row) => scope.baseIds.includes(row.id)) : all
        return {
          items: filtered.map((row) => ({
            id: row.id,
            name: row.name,
            status: row.status,
            documentCount: row.documentCount ?? 0,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt
          })),
          total: filtered.length
        }
      },
      listRootItems: () => []
    })
    return seenScopes
  }

  async function listVisibleKnowledgeBases(sessionId: string, agentId: string): Promise<string[]> {
    const session = agentSessionService.getById(sessionId)
    const agent = agentService.getAgent(agentId)!
    const servers = buildAgentMcpServers(
      session,
      agent,
      new Set([CHERRY_MCP_SERVER.KNOWLEDGE]),
      undefined,
      null,
      resolve('test'),
      [],
      { sourceChannel: null, channels: [], allowAnyOwnedChannel: false }
    )
    const knowledgeServer = servers[CHERRY_MCP_SERVER.KNOWLEDGE]
    expect(knowledgeServer).toBeDefined()

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'kb-test-client', version: '1.0.0' })
    const serverPromise = knowledgeServer.connect(serverTransport)
    try {
      await client.connect(clientTransport)
      const result = await client.callTool({ name: 'kb_list', arguments: {} })
      expect(result.isError).toBeFalsy()
      const text = (result.content as Array<{ type: string; text?: string }>)
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text!)
        .join('\n')
      return text ? [text] : []
    } finally {
      await client.close()
      await serverTransport.close().catch(() => undefined)
      await serverPromise.catch(() => undefined)
    }
  }

  it('persists knowledgeBaseIds, rejects unknown IDs atomically, propagates to Project Coordinators, and scopes kb_* tools', async () => {
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    const paths = vi
      .spyOn(application, 'getPath')
      .mockImplementation((key, file) =>
        key === 'feature.agents.builtin' ? resolve('resources/builtin-agents') : getPath(key, file)
      )
    onTestFinished(() => paths.mockRestore())

    seedKnowledgeBase('kb-alpha', 'Alpha Docs', 'a0')
    seedKnowledgeBase('kb-beta', 'Beta Notes', 'a1')

    expect(await settings.GET({})).toMatchObject({ knowledgeBaseIds: [] })

    // Rejecting a missing KB rolls back without binding Global PA.
    await expect(settings.PATCH({ body: { knowledgeBaseIds: ['kb-alpha', 'kb-missing'] } })).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
    expect(pa.getGlobalBinding()).toBeUndefined()

    // Authorizing kb-alpha persists in deterministic order and notifies AgentService.
    const updatedEvents: string[] = []
    const sub = agentService.onAgentUpdated(({ agentId }) => updatedEvents.push(agentId))
    onTestFinished(() => sub.dispose())

    const saved = await settings.PATCH({ body: { knowledgeBaseIds: ['kb-beta', 'kb-alpha', 'kb-alpha'] } })
    expect(saved).toMatchObject({ knowledgeBaseIds: ['kb-alpha', 'kb-beta'] })
    expect(readPaSettings().knowledgeBaseIds).toEqual(['kb-alpha', 'kb-beta'])

    const global = pa.getGlobalBinding()!
    expect(updatedEvents).toEqual([global.agentId])

    // Enable a project coordinator and confirm it inherits knowledgeBaseIds via resolveSessionAgentSettings.
    const workspaceId = agentWorkspaceService.findOrCreateByPath(resolve('test', 'kb-project')).id
    pa.enableProject({ workspaceId })
    const project = pa.ensureProjectCoordinator(workspaceId)

    expect(getPaSettingsSource(project.mainSessionId, project.agentId)?.knowledgeBaseIds).toEqual([
      'kb-alpha',
      'kb-beta'
    ])
    const resolvedProjectAgent = resolveSessionAgentSettings(
      project.mainSessionId,
      agentService.getAgent(project.agentId)!
    ).agent
    expect(resolvedProjectAgent.knowledgeBaseIds).toEqual(['kb-alpha', 'kb-beta'])

    // Narrow to only kb-alpha and verify real agentMcpServers kb_list sees ONLY kb-alpha on both Global PA and Project Coordinator.
    const seenScopes = installKnowledgeServiceFromDb()
    updatePaSettings({ knowledgeBaseIds: ['kb-alpha'] })
    const [globalScopedText] = await listVisibleKnowledgeBases(global.mainSessionId, global.agentId)
    expect(globalScopedText).toContain('Alpha Docs')
    expect(globalScopedText).not.toContain('Beta Notes')

    const [projectScopedText] = await listVisibleKnowledgeBases(project.mainSessionId, project.agentId)
    expect(projectScopedText).toContain('Alpha Docs')
    expect(projectScopedText).not.toContain('Beta Notes')

    // Clearing knowledgeBaseIds restores default allKnowledgeBases access (both KBs visible).
    updatePaSettings({ knowledgeBaseIds: [] })
    const [globalOpenText] = await listVisibleKnowledgeBases(global.mainSessionId, global.agentId)
    expect(globalOpenText).toContain('Alpha Docs')
    expect(globalOpenText).toContain('Beta Notes')

    const [projectOpenText] = await listVisibleKnowledgeBases(project.mainSessionId, project.agentId)
    expect(projectOpenText).toContain('Alpha Docs')
    expect(projectOpenText).toContain('Beta Notes')

    expect(seenScopes).toEqual([
      { kind: 'restricted', baseIds: ['kb-alpha'] },
      { kind: 'restricted', baseIds: ['kb-alpha'] },
      { kind: 'unrestricted' },
      { kind: 'unrestricted' }
    ])
  })
})
