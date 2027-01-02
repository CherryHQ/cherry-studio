import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Side-effect imports register cross-service lookups in dataServiceRegistry.
import '@data/services/AgentGlobalSkillService'
import '@data/services/AgentSessionMessageService'
import '@data/services/AgentTaskService'
import '@data/services/MessageService'
import '@data/services/ProviderRegistryService'
import { application } from '@application'
import { pluginTable } from '@data/db/schemas/plugin'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantDataService } from '@data/services/AssistantService'
import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { modelService } from '@data/services/ModelService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { providerService } from '@data/services/ProviderService'
import { topicService } from '@data/services/TopicService'
import type { EntityType } from '@shared/data/types/entityType'
import { ENDPOINT_TYPE, type UniqueModelId } from '@shared/data/types/model'

vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: vi.fn() }))

const PLUGIN_ID = 'fixture.cascade'

function seedCustomProviderAndModels(modelIds: readonly string[]): {
  providerId: string
  modelUniqueIds: UniqueModelId[]
} {
  const providerId = `custom-prov-${randomUUID().slice(0, 8)}`
  providerService.create({
    providerId,
    name: 'Custom Provider',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://example.invalid/v1' }
    }
  })
  const created = modelService.create(
    modelIds.map((modelId) => ({
      dto: { providerId, modelId, name: modelId }
    }))
  )
  return { providerId, modelUniqueIds: created.map((model) => model.id) }
}

interface CascadeTestSpec {
  /** Create a target entity and a sibling control entity of the same EntityType. */
  createPair(): { readonly targetId: string; readonly siblingId: string }
  /** Optional soft-delete (trash) action that MUST preserve plugin_entity_state. */
  softDelete?(targetId: string): void
  /** Permanent deletion action that MUST purge target plugin_entity_state in the same Tx. */
  permanentDelete(targetId: string): void
}

/**
 * Compile-time exhaustive guard: adding a new member to `EntityType` in
 * `@cherrystudio/protocol/domain/entity` fails `typecheck` here until its
 * permanent-delete cascade path is wired and verified against real SQLite.
 */
const CASCADE_SPECS = {
  assistant: {
    createPair() {
      const target = assistantDataService.create({ name: 'Target Assistant' })
      const sibling = assistantDataService.create({ name: 'Sibling Assistant' })
      return { targetId: target.id, siblingId: sibling.id }
    },
    softDelete(id) {
      assistantDataService.delete(id)
    },
    permanentDelete(id) {
      assistantDataService.delete(id, { permanent: true })
    }
  },
  topic: {
    createPair() {
      const assistant = assistantDataService.create({ name: 'Topic Owner' })
      const target = topicService.create({ name: 'Target Topic', assistantId: assistant.id })
      const sibling = topicService.create({ name: 'Sibling Topic', assistantId: assistant.id })
      return { targetId: target.id, siblingId: sibling.id }
    },
    softDelete(id) {
      topicService.delete(id)
    },
    permanentDelete(id) {
      topicService.delete(id, { permanent: true })
    }
  },
  model: {
    createPair() {
      const { modelUniqueIds } = seedCustomProviderAndModels(['target-model', 'sibling-model'])
      return { targetId: modelUniqueIds[0], siblingId: modelUniqueIds[1] }
    },
    softDelete(id) {
      const [providerId, modelId] = id.split('::')
      modelService.delete(providerId, modelId)
    },
    permanentDelete(id) {
      const [providerId, modelId] = id.split('::')
      modelService.delete(providerId, modelId, { permanent: true })
    }
  },
  agent: {
    createPair() {
      const { modelUniqueIds } = seedCustomProviderAndModels(['agent-model'])
      const target = agentService.createAgentWithId(randomUUID(), {
        name: 'Target Agent',
        type: 'claude-code',
        model: modelUniqueIds[0]
      })
      const sibling = agentService.createAgentWithId(randomUUID(), {
        name: 'Sibling Agent',
        type: 'claude-code',
        model: modelUniqueIds[0]
      })
      return { targetId: target.id, siblingId: sibling.id }
    },
    softDelete(id) {
      agentService.deleteAgent(id)
    },
    permanentDelete(id) {
      agentService.deleteAgent(id, { permanent: true })
    }
  },
  knowledge: {
    createPair() {
      const target = knowledgeBaseService.create({ name: 'Target KB' })
      const sibling = knowledgeBaseService.create({ name: 'Sibling KB' })
      return { targetId: target.id, siblingId: sibling.id }
    },
    permanentDelete(id) {
      knowledgeBaseService.delete(id)
    }
  },
  session: {
    createPair() {
      const { modelUniqueIds } = seedCustomProviderAndModels(['session-model'])
      const agent = agentService.createAgentWithId(randomUUID(), {
        name: 'Session Owner',
        type: 'claude-code',
        model: modelUniqueIds[0]
      })
      const target = agentSessionService.create({
        name: 'Target Session',
        agentId: agent.id,
        workspace: { type: 'system' }
      })
      const sibling = agentSessionService.create({
        name: 'Sibling Session',
        agentId: agent.id,
        workspace: { type: 'system' }
      })
      return { targetId: target.id, siblingId: sibling.id }
    },
    softDelete(id) {
      agentSessionService.delete(id)
    },
    permanentDelete(id) {
      agentSessionService.delete(id, { permanent: true })
    }
  },
  workspace: {
    createPair() {
      const target = agentWorkspaceService.findOrCreateByPath(`/tmp/cherry-plugin-ws-target-${randomUUID()}`)
      const sibling = agentWorkspaceService.findOrCreateByPath(`/tmp/cherry-plugin-ws-sibling-${randomUUID()}`)
      return { targetId: target.id, siblingId: sibling.id }
    },
    permanentDelete(id) {
      agentSessionService.deleteWorkspaceCascade(id)
    }
  },
  workspace_environment: {
    createPair() {
      const ws = agentWorkspaceService.findOrCreateByPath(`/tmp/cherry-plugin-env-parent-${randomUUID()}`)
      const [target, sibling] = application.get('DbService').withWriteTx((tx) => [
        agentWorkspaceEnvironmentService.createTx(tx, {
          workspaceId: ws.id,
          path: `/tmp/cherry-plugin-env-target-${randomUUID()}`,
          name: 'target-env',
          pluginId: PLUGIN_ID,
          provisionerId: 'worktree'
        }),
        agentWorkspaceEnvironmentService.createTx(tx, {
          workspaceId: ws.id,
          path: `/tmp/cherry-plugin-env-sibling-${randomUUID()}`,
          name: 'sibling-env',
          pluginId: PLUGIN_ID,
          provisionerId: 'worktree'
        })
      ])
      return { targetId: target.id, siblingId: sibling.id }
    },
    permanentDelete(id) {
      agentWorkspaceEnvironmentService.deleteById(id)
    }
  }
} satisfies Record<EntityType, CascadeTestSpec>

describe('PluginStorageService permanent-delete cascade across all EntityType owners', () => {
  setupTestDatabase()

  beforeEach(() => {
    application
      .get('DbService')
      .getDb()
      .insert(pluginTable)
      .values({ id: PLUGIN_ID, source: 'local', enabled: true })
      .onConflictDoNothing()
      .run()
  })

  for (const [entityType, spec] of Object.entries(CASCADE_SPECS) as Array<[EntityType, CascadeTestSpec]>) {
    it(`purges plugin_entity_state on permanent ${entityType} deletion and preserves it on soft-delete`, () => {
      const { targetId, siblingId } = spec.createPair()

      pluginStorageService.setEntity(PLUGIN_ID, entityType, targetId, 'meta', 'k1', { owned: 'target' })
      pluginStorageService.setEntity(PLUGIN_ID, entityType, siblingId, 'meta', 'k1', { owned: 'sibling' })

      if (spec.softDelete) {
        spec.softDelete(targetId)
        // Soft-delete (moving to Trash) MUST preserve plugin metadata so restore is lossless
        expect(pluginStorageService.getEntity(PLUGIN_ID, entityType, targetId, 'meta', 'k1')?.value).toEqual({
          owned: 'target'
        })
      }

      spec.permanentDelete(targetId)

      expect(pluginStorageService.getEntity(PLUGIN_ID, entityType, targetId, 'meta', 'k1')).toBeUndefined()
      expect(pluginStorageService.getEntity(PLUGIN_ID, entityType, siblingId, 'meta', 'k1')?.value).toEqual({
        owned: 'sibling'
      })
    })
  }

  it('cascades plugin_entity_state purge for child models when a custom provider is deleted', () => {
    const { providerId, modelUniqueIds } = seedCustomProviderAndModels(['m1'])
    pluginStorageService.setEntity(PLUGIN_ID, 'model', modelUniqueIds[0], 'meta', 'cfg', { enabled: true })

    providerService.delete(providerId)
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'model', modelUniqueIds[0], 'meta', 'cfg')?.value).toEqual({
      enabled: true
    })

    providerService.delete(providerId, { permanent: true })
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'model', modelUniqueIds[0], 'meta', 'cfg')).toBeUndefined()
  })

  it('cascades plugin_entity_state purge for both workspace and its child sessions on workspace cascade delete', () => {
    const { modelUniqueIds } = seedCustomProviderAndModels(['ws-model'])
    const agent = agentService.createAgentWithId(randomUUID(), {
      name: 'WS Owner',
      type: 'claude-code',
      model: modelUniqueIds[0]
    })
    const ws = agentWorkspaceService.findOrCreateByPath(`/tmp/cherry-plugin-ws-cascade-${randomUUID()}`)
    const session = agentSessionService.create({
      name: 'WS Session',
      agentId: agent.id,
      workspace: { type: 'user', workspaceId: ws.id }
    })

    pluginStorageService.setEntity(PLUGIN_ID, 'workspace', ws.id, 'meta', 'root', { ok: true })
    pluginStorageService.setEntity(PLUGIN_ID, 'session', session.id, 'worktree', 'repo', { branch: 'feat/ws' })

    agentSessionService.deleteWorkspaceCascade(ws.id)

    expect(pluginStorageService.getEntity(PLUGIN_ID, 'workspace', ws.id, 'meta', 'root')).toBeUndefined()
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'session', session.id, 'worktree', 'repo')).toBeUndefined()
  })

  it('cascades plugin_entity_state purge to child archive sessions on root-only permanent delete and expired purge', () => {
    const { modelUniqueIds } = seedCustomProviderAndModels(['child-cascade-model'])
    const agent = agentService.createAgentWithId(randomUUID(), {
      name: 'Child Cascade Owner',
      type: 'claude-code',
      model: modelUniqueIds[0]
    })
    const ws = agentWorkspaceService.findOrCreateByPath(`/tmp/cherry-plugin-ws-child-${randomUUID()}`)
    const root = agentSessionService.create({
      name: 'Root User WS Session',
      agentId: agent.id,
      workspace: { type: 'user', workspaceId: ws.id }
    })
    const sibling = agentSessionService.create({
      name: 'Sibling User WS Session',
      agentId: agent.id,
      workspace: { type: 'user', workspaceId: ws.id }
    })
    const childId = application
      .get('DbService')
      .withWriteTx((tx) => agentSessionService.createChildArchiveTx(tx, root.id, 'Child Archive'))

    pluginStorageService.setEntity(PLUGIN_ID, 'session', root.id, 'meta', 'role', { kind: 'root' })
    pluginStorageService.setEntity(PLUGIN_ID, 'session', childId, 'meta', 'role', { kind: 'child' })
    pluginStorageService.setEntity(PLUGIN_ID, 'session', sibling.id, 'meta', 'role', { kind: 'sibling' })

    // Trash preserves both root and child metadata; root-only permanent delete purges both without touching sibling.
    agentSessionService.delete(root.id)
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'session', root.id, 'meta', 'role')?.value).toEqual({
      kind: 'root'
    })
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'session', childId, 'meta', 'role')?.value).toEqual({
      kind: 'child'
    })

    agentSessionService.delete(root.id, { permanent: true })
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'session', root.id, 'meta', 'role')).toBeUndefined()
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'session', childId, 'meta', 'role')).toBeUndefined()
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'session', sibling.id, 'meta', 'role')?.value).toEqual({
      kind: 'sibling'
    })

    // purgeExpiredByIdsTx targeting an expired root also purges its cascaded child archive.
    const expiredRoot = agentSessionService.create({
      name: 'Expired Root',
      agentId: agent.id,
      workspace: { type: 'user', workspaceId: ws.id }
    })
    const expiredChildId = application
      .get('DbService')
      .withWriteTx((tx) => agentSessionService.createChildArchiveTx(tx, expiredRoot.id, 'Expired Child'))
    pluginStorageService.setEntity(PLUGIN_ID, 'session', expiredRoot.id, 'meta', 'role', { kind: 'exp-root' })
    pluginStorageService.setEntity(PLUGIN_ID, 'session', expiredChildId, 'meta', 'role', { kind: 'exp-child' })

    application.get('DbService').withWriteTx((tx) => {
      agentSessionService.trashByIdsTx(tx, [expiredRoot.id], { deletedAt: 100 })
      const purged = agentSessionService.purgeExpiredByIdsTx(tx, [expiredRoot.id], 200)
      expect(purged).toEqual(expect.arrayContaining([expiredRoot.id, expiredChildId]))
    })
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'session', expiredRoot.id, 'meta', 'role')).toBeUndefined()
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'session', expiredChildId, 'meta', 'role')).toBeUndefined()
  })

  it('purges child archive plugin_entity_state when parent and child delete together in batch or workspace cascade', () => {
    const { modelUniqueIds } = seedCustomProviderAndModels(['batch-child-model'])
    const agent = agentService.createAgentWithId(randomUUID(), {
      name: 'Batch Child Agent',
      type: 'claude-code',
      model: modelUniqueIds[0]
    })
    const wsAgent = agentWorkspaceService.findOrCreateByPath(`/tmp/cherry-plugin-ws-agent-batch-${randomUUID()}`)
    const root1 = agentSessionService.create({
      name: 'Batch Root 1',
      agentId: agent.id,
      workspace: { type: 'user', workspaceId: wsAgent.id }
    })
    const child1 = application
      .get('DbService')
      .withWriteTx((tx) => agentSessionService.createChildArchiveTx(tx, root1.id, 'Batch Child 1'))

    pluginStorageService.setEntity(PLUGIN_ID, 'session', root1.id, 'meta', 'role', { kind: 'root1' })
    pluginStorageService.setEntity(PLUGIN_ID, 'session', child1, 'meta', 'role', { kind: 'child1' })

    // deleteByAgentId permanent deletes both parent and child in the same batch.
    agentSessionService.deleteByAgentId(agent.id)
    const agentDeleteResult = agentSessionService.deleteByAgentId(agent.id, { permanent: true })
    expect(agentDeleteResult.deletedIds).toEqual(expect.arrayContaining([root1.id, child1]))
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'session', root1.id, 'meta', 'role')).toBeUndefined()
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'session', child1, 'meta', 'role')).toBeUndefined()

    // Workspace cascade also purges parent and child archives together.
    const wsCascade = agentWorkspaceService.findOrCreateByPath(`/tmp/cherry-plugin-ws-child-cascade-${randomUUID()}`)
    const root2 = agentSessionService.create({
      name: 'Workspace Cascade Root',
      agentId: agent.id,
      workspace: { type: 'user', workspaceId: wsCascade.id }
    })
    const child2 = application
      .get('DbService')
      .withWriteTx((tx) => agentSessionService.createChildArchiveTx(tx, root2.id, 'Workspace Cascade Child'))

    pluginStorageService.setEntity(PLUGIN_ID, 'session', root2.id, 'meta', 'role', { kind: 'root2' })
    pluginStorageService.setEntity(PLUGIN_ID, 'session', child2, 'meta', 'role', { kind: 'child2' })

    const wsResult = agentSessionService.deleteWorkspaceCascade(wsCascade.id)
    expect(wsResult.deletedIds).toEqual(expect.arrayContaining([root2.id, child2]))
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'session', root2.id, 'meta', 'role')).toBeUndefined()
    expect(pluginStorageService.getEntity(PLUGIN_ID, 'session', child2, 'meta', 'role')).toBeUndefined()
  })
})
