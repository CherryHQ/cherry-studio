import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import '@data/services/AgentGlobalSkillService'
import '@data/services/AgentSessionMessageService'
import '@data/services/AgentTaskService'
import '@data/services/MessageService'
import '@data/services/ProviderRegistryService'
import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import {
  evictAgentWorkbenchTabGroups,
  initAgentWorkbenchTabGroupsStore
} from '@data/services/agentWorkbenchTabGroupsStore'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { agentWorkbenchTabGroupsKey } from '@shared/data/cache/agentWorkbenchTabGroups'
import type { AgentWorkbenchSessionTabGroups } from '@shared/data/cache/cacheValueTypes'
import { isTemplateKey, templateToRegex } from '@shared/data/cache/templateKey'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: vi.fn() }))

function seedAgentSessionFixture(nameSuffix: string) {
  const providerId = `wb-prov-${randomUUID().slice(0, 8)}`
  providerService.create({
    providerId,
    name: 'WB Provider',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://example.invalid/v1' }
    }
  })
  const [model] = modelService.create([{ dto: { providerId, modelId: `wb-model-${nameSuffix}`, name: nameSuffix } }])
  const agent = agentService.createAgentWithId(randomUUID(), {
    name: `Agent ${nameSuffix}`,
    type: 'claude-code',
    model: model.id
  })
  return { agent }
}

describe('agentWorkbenchTabGroupsStore', () => {
  setupTestDatabase()

  let disposeStore: (() => void) | null = null
  const sharedSubs = new Map<string, Set<(newValue: unknown, oldValue: unknown, concreteKey: string) => void>>()

  beforeEach(() => {
    MockMainCacheServiceUtils.resetMocks()
    sharedSubs.clear()

    const cache = application.get('CacheService')
    vi.spyOn(cache, 'subscribeSharedChange').mockImplementation((key, cb) => {
      const pattern = String(key)
      let set = sharedSubs.get(pattern)
      if (!set) {
        set = new Set()
        sharedSubs.set(pattern, set)
      }
      const wrapped = cb as (newValue: unknown, oldValue: unknown, concreteKey: string) => void
      set.add(wrapped)
      return () => {
        set?.delete(wrapped)
      }
    })

    const origSetShared = vi.mocked(cache.setShared).getMockImplementation()!
    vi.spyOn(cache, 'setShared').mockImplementation((key, value, ttl) => {
      const concreteKey = String(key)
      const oldValue = cache.getShared(key)
      origSetShared(key, value, ttl)
      for (const [pattern, listeners] of sharedSubs.entries()) {
        const matched =
          pattern === concreteKey || (isTemplateKey(pattern) && templateToRegex(pattern).test(concreteKey))
        if (!matched) continue
        for (const listener of listeners) listener(value, oldValue, concreteKey)
      }
    })

    const origDeleteShared = vi.mocked(cache.deleteShared).getMockImplementation()!
    vi.spyOn(cache, 'deleteShared').mockImplementation((key) => {
      const concreteKey = String(key)
      const oldValue = cache.getShared(key)
      const result = origDeleteShared(key)
      if (oldValue !== undefined) {
        for (const [pattern, listeners] of sharedSubs.entries()) {
          const matched =
            pattern === concreteKey || (isTemplateKey(pattern) && templateToRegex(pattern).test(concreteKey))
          if (!matched) continue
          for (const listener of listeners) listener(undefined, oldValue, concreteKey)
        }
      }
      return result
    })
  })

  afterEach(() => {
    disposeStore?.()
    disposeStore = null
    vi.restoreAllMocks()
  })

  it('prunes deleted/orphaned sessions on boot, seeds surviving entries, and merges multi-window updates atomically per session', () => {
    const { agent } = seedAgentSessionFixture('multi-win')
    const sessionA = agentSessionService.create({
      name: 'Session A',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    const sessionB = agentSessionService.create({
      name: 'Session B',
      agentId: agent.id,
      workspace: { type: 'system' }
    })

    const cache = application.get('CacheService')
    const initialA: AgentWorkbenchSessionTabGroups = {
      rightKeys: ['files'],
      bottomKeys: [],
      rightActiveKey: 'files',
      bottomActiveKey: null,
      rightOpen: true,
      bottomOpen: false
    }
    cache.setPersist('agent.workbench.tab_groups', {
      [sessionA.id]: initialA,
      'orphaned-deleted-session': { rightKeys: ['changes'], rightOpen: true }
    })

    disposeStore = initAgentWorkbenchTabGroupsStore()

    // Orphaned session entry was pruned from MainPersistCache and never seeded into SharedCache.
    expect(cache.getPersist('agent.workbench.tab_groups')).toEqual({ [sessionA.id]: initialA })
    expect(cache.getShared(agentWorkbenchTabGroupsKey(sessionA.id))).toEqual(initialA)
    expect(cache.getShared(agentWorkbenchTabGroupsKey('orphaned-deleted-session'))).toBeUndefined()

    // Simulate two detached windows writing different sessions independently before either observes the other's layout.
    const nextA: AgentWorkbenchSessionTabGroups = {
      rightKeys: ['files', 'changes'],
      bottomKeys: ['terminal:t1'],
      rightActiveKey: 'changes',
      bottomActiveKey: 'terminal:t1',
      rightOpen: true,
      bottomOpen: true
    }
    const nextB: AgentWorkbenchSessionTabGroups = {
      rightKeys: ['trace'],
      bottomKeys: [],
      rightActiveKey: 'trace',
      bottomActiveKey: null,
      rightOpen: true,
      bottomOpen: false
    }
    cache.setShared(agentWorkbenchTabGroupsKey(sessionA.id), nextA)
    cache.setShared(agentWorkbenchTabGroupsKey(sessionB.id), nextB)

    // Both session entries survive in MainPersistCache without overwriting each other.
    expect(cache.getPersist('agent.workbench.tab_groups')).toEqual({
      [sessionA.id]: nextA,
      [sessionB.id]: nextB
    })
  })

  it('evicts entries on permanent session deletion, batch purge, and workspace cascade while keeping survivors intact', () => {
    const { agent } = seedAgentSessionFixture('evict')
    const wsCascade = agentWorkspaceService.findOrCreateByPath(`/tmp/wb-cascade-${randomUUID()}`)
    const sessionSingle = agentSessionService.create({
      name: 'Delete Single',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    const sessionBatch = agentSessionService.create({
      name: 'Delete Batch',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    const sessionWorkspace = agentSessionService.create({
      name: 'Workspace Cascade',
      agentId: agent.id,
      workspace: { type: 'user', workspaceId: wsCascade.id }
    })
    const sessionSurvivor = agentSessionService.create({
      name: 'Survivor',
      agentId: agent.id,
      workspace: { type: 'system' }
    })

    disposeStore = initAgentWorkbenchTabGroupsStore()
    const cache = application.get('CacheService')

    for (const session of [sessionSingle, sessionBatch, sessionWorkspace, sessionSurvivor]) {
      cache.setShared(agentWorkbenchTabGroupsKey(session.id), {
        rightKeys: ['files'],
        rightActiveKey: 'files',
        rightOpen: true,
        bottomOpen: false
      })
    }

    // Soft trash preserves restorable layout until permanently deleted.
    agentSessionService.delete(sessionSingle.id)
    expect(cache.getPersist('agent.workbench.tab_groups')[sessionSingle.id]).toBeDefined()

    // Permanent delete evicts both MainPersistCache and SharedCache.
    agentSessionService.delete(sessionSingle.id, { permanent: true })
    expect(cache.getPersist('agent.workbench.tab_groups')[sessionSingle.id]).toBeUndefined()
    expect(cache.getShared(agentWorkbenchTabGroupsKey(sessionSingle.id))).toBeUndefined()

    // Batch permanent delete & workspace cascade both evict their deleted sessions.
    agentSessionService.deleteByIdsWithImpact([sessionBatch.id], { permanent: true, targetState: 'active' })
    expect(cache.getPersist('agent.workbench.tab_groups')[sessionBatch.id]).toBeUndefined()
    expect(cache.getShared(agentWorkbenchTabGroupsKey(sessionBatch.id))).toBeUndefined()

    agentSessionService.deleteWorkspaceCascadeWithImpact(wsCascade.id)
    expect(cache.getPersist('agent.workbench.tab_groups')[sessionWorkspace.id]).toBeUndefined()
    expect(cache.getShared(agentWorkbenchTabGroupsKey(sessionWorkspace.id))).toBeUndefined()

    // Direct notifyPurged / evict helper leaves surviving sessions untouched.
    evictAgentWorkbenchTabGroups(['non-existent-id'])
    expect(cache.getPersist('agent.workbench.tab_groups')[sessionSurvivor.id]).toBeDefined()
    expect(cache.getShared(agentWorkbenchTabGroupsKey(sessionSurvivor.id))).toBeDefined()
  })
})
