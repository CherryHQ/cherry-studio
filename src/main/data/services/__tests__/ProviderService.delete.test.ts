/**
 * Regression tests for ProviderService.delete — preset provider protection boundary.
 *
 * Regression: The guard `provider.presetProviderId === providerId` was previously
 * absent, allowing canonical preset providers ('openai', 'anthropic', etc.) to be
 * deleted directly. User-created copies that inherit from a preset must still be
 * deletable.
 */

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { pinTable } from '@data/db/schemas/pin'
import { preferenceTable } from '@data/db/schemas/preference'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { vaultSecretTable } from '@data/db/schemas/vault'
import { PreferenceService } from '@data/PreferenceService'
import { agentProviderService } from '@data/services/AgentProviderService'
import { assistantDataService } from '@data/services/AssistantService'
import { pinService } from '@data/services/PinService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { generateOrderKeyBetween, generateOrderKeySequence } from '@data/services/utils/orderKey'
import { ErrorCode } from '@shared/data/api/errors'
import { CHERRY_CLOUD_PROVIDER_ID, CHERRYAI_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { type Assistant, DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'
import type { Pin } from '@shared/data/types/pin'
import { DEFAULT_REDACTION_SETTINGS } from '@shared/data/types/redaction'

vi.unmock('@main/data/PreferenceService')

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

describe('ProviderService.delete — preset protection boundary', () => {
  const dbh = setupTestDatabase({ vault: true })

  beforeEach(() => vi.stubEnv('CHERRY_EDITION', 'global'))

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('should throw when deleting a canonical preset provider (providerId === presetProviderId)', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'openai',
      presetProviderId: 'openai',
      name: 'OpenAI',
      orderKey: generateOrderKeyBetween(null, null)
    })

    expect(() => providerService.delete('openai')).toThrow(/Cannot delete preset provider/)

    // Verify row is still present
    const rows = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'openai'))
    expect(rows).toHaveLength(1)
  })

  it('rejects deleting the managed Cherry Cloud provider', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: CHERRY_CLOUD_PROVIDER_ID,
      presetProviderId: CHERRYAI_PROVIDER_ID,
      name: 'CherryAI',
      orderKey: generateOrderKeyBetween(null, null)
    })

    let error: unknown
    try {
      providerService.delete(CHERRY_CLOUD_PROVIDER_ID)
    } catch (caught) {
      error = caught
    }
    expect(error).toMatchObject({ code: ErrorCode.INVALID_OPERATION, status: 400 })

    const rows = await dbh.db
      .select()
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, CHERRY_CLOUD_PROVIDER_ID))
    expect(rows).toHaveLength(1)
  })

  it('should NOT throw when deleting a user-created provider that inherits from a preset', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'openai-work',
      presetProviderId: 'openai',
      name: 'OpenAI Work',
      orderKey: generateOrderKeyBetween(null, null)
    })

    expect(providerService.delete('openai-work')).toBeUndefined()

    const rows = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'openai-work'))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.deletedAt).toEqual(expect.any(Number))

    expect(providerService.delete('openai-work', { permanent: true })).toBeUndefined()
    const purged = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'openai-work'))
    expect(purged).toHaveLength(0)
  })

  it('retains vaulted credentials for a trashed Provider until permanent deletion', () => {
    const providerId = 'provider-vault-lifecycle'
    const key = 'fixture-key-for-vault'
    dbh.db.insert(userProviderTable).values({ providerId, name: 'Vaulted Provider', orderKey: 'a0' }).run()
    providerService.addApiKey(providerId, key)

    providerService.delete(providerId)
    expect(dbh.db.select().from(vaultSecretTable).all()).toHaveLength(1)

    providerService.restore(providerId)
    expect(providerService.getApiKeysForRuntime(providerId)).toEqual([expect.objectContaining({ key })])

    providerService.delete(providerId)
    providerService.delete(providerId, { permanent: true })
    expect(dbh.db.select().from(vaultSecretTable).all()).toEqual([])
  })

  it('should throw when deleting a canonical preset that groups under another preset (zai → zhipu)', async () => {
    // zai is a registry row whose presetProviderId is 'zhipu' (grouping),
    // so the providerId === presetProviderId guard alone would let it be
    // deleted. The registry check must still protect it.
    vi.spyOn(providerRegistryService, 'isRegistryProvider').mockImplementation((id) => id === 'zai')

    await dbh.db.insert(userProviderTable).values({
      providerId: 'zai',
      presetProviderId: 'zhipu',
      name: 'Z.ai',
      orderKey: generateOrderKeyBetween(null, null)
    })

    expect(() => providerService.delete('zai')).toThrow(/Cannot delete preset provider/)
    const rows = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'zai'))
    expect(rows).toHaveLength(1)
  })

  it('should NOT throw when deleting a user clone whose presetProviderId points at a grouped preset', async () => {
    vi.spyOn(providerRegistryService, 'isRegistryProvider').mockImplementation((id) => id === 'zai')

    await dbh.db.insert(userProviderTable).values({
      providerId: 'zai-personal',
      presetProviderId: 'zhipu',
      name: 'Z.ai Personal',
      orderKey: generateOrderKeyBetween(null, null)
    })

    expect(providerService.delete('zai-personal')).toBeUndefined()
    const rows = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'zai-personal'))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.deletedAt).toEqual(expect.any(Number))

    expect(providerService.delete('zai-personal', { permanent: true })).toBeUndefined()
    const purged = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'zai-personal'))
    expect(purged).toHaveLength(0)
  })

  it('should NOT throw when a future registry entry collides with a fully custom provider id', async () => {
    vi.spyOn(providerRegistryService, 'isRegistryProvider').mockImplementation((id) => id === 'my-local-llm')

    await dbh.db.insert(userProviderTable).values({
      providerId: 'my-local-llm',
      presetProviderId: null,
      name: 'My Local LLM',
      orderKey: generateOrderKeyBetween(null, null)
    })

    expect(providerService.delete('my-local-llm')).toBeUndefined()

    const rows = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'my-local-llm'))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.deletedAt).toEqual(expect.any(Number))

    expect(providerService.delete('my-local-llm', { permanent: true })).toBeUndefined()
    const purged = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'my-local-llm'))
    expect(purged).toHaveLength(0)
  })

  it.each(['chat.default_model_id', 'feature.quick_assistant.model_id', 'feature.translate.model_id'] as const)(
    'blocks deletion while the provider owns the default model for %s',
    async (key) => {
      const id = createUniqueModelId('office', 'gpt-4o')
      await dbh.db.insert(userProviderTable).values({ providerId: 'office', name: 'Office', orderKey: 'a0' })
      await dbh.db.insert(userModelTable).values({
        id,
        providerId: 'office',
        modelId: 'gpt-4o',
        name: 'GPT-4o',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      const preferences = application.get('PreferenceService')
      const previous = preferences.get(key)
      try {
        await preferences.set(key, id)
        expect(() => providerService.delete('office')).toThrow(/default model/)
        expect(dbh.db.select().from(userModelTable).where(eq(userModelTable.id, id)).get()).toBeDefined()
        await preferences.set(key, createUniqueModelId('personal', 'gpt-4o'))
        expect(() => providerService.delete('office')).not.toThrow()
      } finally {
        await preferences.set(key, previous)
      }
    }
  )

  it('should bulk purge pins for models owned by the deleted provider', async () => {
    const [openaiWorkOrderKey, anthropicWorkOrderKey, gpt4oOrderKey, o3OrderKey, claudeOrderKey] =
      generateOrderKeySequence(5)

    await dbh.db.insert(userProviderTable).values([
      {
        providerId: 'openai-work',
        presetProviderId: 'openai',
        name: 'OpenAI Work',
        orderKey: openaiWorkOrderKey
      },
      {
        providerId: 'anthropic-work',
        presetProviderId: 'anthropic',
        name: 'Anthropic Work',
        orderKey: anthropicWorkOrderKey
      }
    ])
    const targetModelIds = [createUniqueModelId('openai-work', 'gpt-4o'), createUniqueModelId('openai-work', 'o3')]
    const siblingModelId = createUniqueModelId('anthropic-work', 'claude-3')
    await dbh.db.insert(userModelTable).values([
      {
        id: targetModelIds[0],
        providerId: 'openai-work',
        modelId: 'gpt-4o',
        name: 'GPT-4o',
        capabilities: [],
        supportsStreaming: true,
        orderKey: gpt4oOrderKey
      },
      {
        id: targetModelIds[1],
        providerId: 'openai-work',
        modelId: 'o3',
        name: 'o3',
        capabilities: [],
        supportsStreaming: true,
        orderKey: o3OrderKey
      },
      {
        id: siblingModelId,
        providerId: 'anthropic-work',
        modelId: 'claude-3',
        name: 'Claude 3',
        capabilities: [],
        supportsStreaming: true,
        orderKey: claudeOrderKey
      }
    ])
    const targetPins: Pin[] = []
    for (const entityId of targetModelIds) {
      targetPins.push(pinService.pin({ entityType: 'model', entityId }))
    }
    const siblingPin = pinService.pin({ entityType: 'model', entityId: siblingModelId })
    notifyDataApiDataChangeMock.mockClear()

    providerService.delete('openai-work')
    expect(
      await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'openai-work'))
    ).toHaveLength(1)
    expect(await dbh.db.select().from(userModelTable).where(eq(userModelTable.providerId, 'openai-work'))).toHaveLength(
      2
    )
    expect(await dbh.db.select().from(pinTable)).toHaveLength(3)
    expect(notifyDataApiDataChangeMock).not.toHaveBeenCalledWith([{ endpoint: '/pins', kind: 'membership' }])

    notifyDataApiDataChangeMock.mockClear()
    providerService.delete('openai-work', { permanent: true })

    const pins = await dbh.db.select().from(pinTable)
    for (const pin of targetPins) {
      expect(pins.find((row) => row.id === pin.id)).toBeUndefined()
    }
    expect(pins.find((row) => row.id === siblingPin.id)).toBeDefined()
    expect(notifyDataApiDataChangeMock).toHaveBeenNthCalledWith(1, [{ endpoint: '/pins', kind: 'membership' }])
    expect(notifyDataApiDataChangeMock).toHaveBeenNthCalledWith(2, [
      { endpoint: '/models', kind: 'membership', entityIds: targetModelIds }
    ])
  })

  it('publishes model and affected session effects when deleting the provider clears a session override', async () => {
    const [openaiWorkOrderKey, providerOpenaiOrderKey, gpt4oOrderKey, siblingOrderKey, sessionWorkspaceOrderKey] =
      generateOrderKeySequence(5)
    await dbh.db.insert(userProviderTable).values([
      { providerId: 'openai-work', presetProviderId: 'openai', name: 'OpenAI Work', orderKey: openaiWorkOrderKey },
      { providerId: 'anthropic', presetProviderId: null, name: 'Anthropic', orderKey: providerOpenaiOrderKey }
    ])
    const targetModelId = createUniqueModelId('openai-work', 'gpt-4o')
    const siblingModelId = createUniqueModelId('anthropic', 'claude-3')
    await dbh.db.insert(userModelTable).values([
      {
        id: targetModelId,
        providerId: 'openai-work',
        modelId: 'gpt-4o',
        name: 'GPT-4o',
        capabilities: [],
        supportsStreaming: true,
        orderKey: gpt4oOrderKey
      },
      {
        id: siblingModelId,
        providerId: 'anthropic',
        modelId: 'claude-3',
        name: 'Claude 3',
        capabilities: [],
        supportsStreaming: true,
        orderKey: siblingOrderKey
      }
    ])
    await dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-provider-fx', name: 'W', path: '/tmp/ws-provider-fx', orderKey: sessionWorkspaceOrderKey })
    await dbh.db.insert(agentSessionTable).values([
      { id: 'session-provider-target', name: '', workspaceId: 'ws-provider-fx', model: targetModelId, orderKey: 'a0' },
      { id: 'session-provider-sibling', name: '', workspaceId: 'ws-provider-fx', model: siblingModelId, orderKey: 'a1' }
    ])
    notifyDataApiDataChangeMock.mockClear()

    providerService.delete('openai-work')
    const [trashedTarget] = await dbh.db
      .select()
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, 'session-provider-target'))
    expect(trashedTarget.model).toBe(targetModelId)
    expect(notifyDataApiDataChangeMock).not.toHaveBeenCalledWith([{ endpoint: '/pins', kind: 'membership' }])

    notifyDataApiDataChangeMock.mockClear()
    providerService.delete('openai-work', { permanent: true })

    expect(notifyDataApiDataChangeMock).toHaveBeenNthCalledWith(2, [
      { endpoint: '/models', kind: 'membership', entityIds: [targetModelId] },
      { endpoint: '/agent-sessions/:sessionId', entityIds: ['session-provider-target'] }
    ])
    // The FK cascade cleared the override of the deleted provider's model...
    const [target] = await dbh.db
      .select()
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, 'session-provider-target'))
    expect(target.model).toBeNull()
    // ...while the sibling session's override on another provider is untouched.
    const [sibling] = await dbh.db
      .select()
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, 'session-provider-sibling'))
    expect(sibling.model).toBe(siblingModelId)
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([{ endpoint: '/pins', kind: 'membership' }])
  })

  it('purges pins for every model under the provider as part of the delete transaction', async () => {
    const gpt4 = createUniqueModelId('openai-work', 'gpt-4')
    const gpt35 = createUniqueModelId('openai-work', 'gpt-3.5')
    const claude = createUniqueModelId('anthropic', 'claude-3')
    const openaiWorkOrderKey = generateOrderKeyBetween(null, null)
    const anthropicOrderKey = generateOrderKeyBetween(openaiWorkOrderKey, null)
    const [gpt4OrderKey, gpt35OrderKey, claudeOrderKey] = generateOrderKeySequence(3)

    await dbh.db.insert(userProviderTable).values([
      {
        providerId: 'openai-work',
        presetProviderId: 'openai',
        name: 'OpenAI Work',
        orderKey: openaiWorkOrderKey
      },
      {
        providerId: 'anthropic',
        presetProviderId: null,
        name: 'Anthropic',
        orderKey: anthropicOrderKey
      }
    ])
    await dbh.db.insert(userModelTable).values([
      {
        id: gpt4,
        providerId: 'openai-work',
        modelId: 'gpt-4',
        name: 'GPT-4',
        capabilities: [],
        supportsStreaming: true,
        orderKey: gpt4OrderKey
      },
      {
        id: gpt35,
        providerId: 'openai-work',
        modelId: 'gpt-3.5',
        name: 'GPT-3.5',
        capabilities: [],
        supportsStreaming: true,
        orderKey: gpt35OrderKey
      },
      {
        id: claude,
        providerId: 'anthropic',
        modelId: 'claude-3',
        name: 'Claude 3',
        capabilities: [],
        supportsStreaming: true,
        orderKey: claudeOrderKey
      }
    ])
    await dbh.db.insert(pinTable).values([
      { entityType: 'model', entityId: gpt4, orderKey: 'a0' },
      { entityType: 'model', entityId: gpt35, orderKey: 'a1' },
      { entityType: 'model', entityId: claude, orderKey: 'a2' }
    ])

    providerService.delete('openai-work')
    expect(await dbh.db.select().from(pinTable)).toHaveLength(3)
    expect(await dbh.db.select().from(userModelTable).where(eq(userModelTable.providerId, 'openai-work'))).toHaveLength(
      2
    )

    providerService.delete('openai-work', { permanent: true })

    // Pins for the permanently deleted provider's models are gone.
    const deletedProviderPins = await dbh.db.select().from(pinTable).where(eq(pinTable.entityId, gpt4))
    expect(deletedProviderPins).toHaveLength(0)
    const gpt35Pins = await dbh.db.select().from(pinTable).where(eq(pinTable.entityId, gpt35))
    expect(gpt35Pins).toHaveLength(0)

    // Other providers' pins are untouched.
    const survivingPins = await dbh.db.select().from(pinTable).where(eq(pinTable.entityId, claude))
    expect(survivingPins).toHaveLength(1)
  })

  it('notifies live agent reads when an agent ran on one of its models', async () => {
    const modelId = createUniqueModelId('my-local-llm', 'llama')
    const [providerOrderKey, modelOrderKey] = generateOrderKeySequence(2)
    await dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'my-local-llm', name: 'My Local LLM', orderKey: providerOrderKey })
    await dbh.db.insert(userModelTable).values({
      id: modelId,
      providerId: 'my-local-llm',
      modelId: 'llama',
      name: 'Llama',
      capabilities: [],
      supportsStreaming: true,
      orderKey: modelOrderKey
    })
    await dbh.db
      .insert(agentTable)
      .values({ id: 'agent-1', type: 'claude-code', name: 'Agent', instructions: '', model: modelId, orderKey: 'a0' })
    notifyDataApiDataChangeMock.mockClear()

    providerService.delete('my-local-llm')
    expect((await dbh.db.select().from(agentTable))[0]?.model).toBe(modelId)
    expect(notifyDataApiDataChangeMock).not.toHaveBeenCalledWith([
      { endpoint: '/agents', kind: 'projection' },
      { endpoint: '/agents/:agentId' }
    ])

    notifyDataApiDataChangeMock.mockClear()
    providerService.delete('my-local-llm', { permanent: true })

    const [agent] = await dbh.db.select().from(agentTable)
    expect(agent.model).toBeNull()
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
      { endpoint: '/agents', kind: 'projection' },
      { endpoint: '/agents/:agentId' }
    ])
  })

  it('clears Local Agent defaults and session overrides only for the deleted provider', async () => {
    const workGpt4 = createUniqueModelId('openai-work', 'gpt-4o')
    const workOther = createUniqueModelId('openai-work', 'o3')
    const otherClaude = createUniqueModelId('anthropic-other', 'claude-sonnet')
    const [p1, p2, m1, m2, m3] = generateOrderKeySequence(5)

    await dbh.db.insert(userProviderTable).values([
      { providerId: 'openai-work', name: 'OpenAI Work', orderKey: p1 },
      { providerId: 'anthropic-other', name: 'Anthropic Other', orderKey: p2 }
    ])
    await dbh.db.insert(userModelTable).values([
      {
        id: workGpt4,
        providerId: 'openai-work',
        modelId: 'gpt-4o',
        name: 'GPT-4o',
        capabilities: [],
        supportsStreaming: true,
        orderKey: m1
      },
      {
        id: workOther,
        providerId: 'openai-work',
        modelId: 'o3',
        name: 'o3',
        capabilities: [],
        supportsStreaming: true,
        orderKey: m2
      },
      {
        id: otherClaude,
        providerId: 'anthropic-other',
        modelId: 'claude-sonnet',
        name: 'Claude',
        capabilities: [],
        supportsStreaming: true,
        orderKey: m3
      }
    ])
    await dbh.db
      .insert(agentTable)
      .values({ id: 'agent-local-del', type: 'local', name: 'Local', instructions: '', model: null, orderKey: 'a0' })
    agentProviderService.setBindingTx(dbh.db, 'agent-local-del', {
      presetId: 'claude',
      enabled: true,
      sourceModelViaGateway: true,
      sourceModelId: workGpt4
    })
    await dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-local-del', name: 'WS', path: '/ws-local-del', orderKey: 'a0' })
    await dbh.db.insert(agentSessionTable).values([
      {
        id: 'session-work-1',
        name: 'W1',
        agentId: 'agent-local-del',
        workspaceId: 'ws-local-del',
        orderKey: 'a0',
        lastActivityAt: 1,
        localModel: { kind: 'cherry', modelId: workGpt4 }
      },
      {
        id: 'session-work-2',
        name: 'W2',
        agentId: 'agent-local-del',
        workspaceId: 'ws-local-del',
        orderKey: 'a1',
        lastActivityAt: 1,
        localModel: { kind: 'cherry', modelId: workOther }
      },
      {
        id: 'session-other-cherry',
        name: 'Other',
        agentId: 'agent-local-del',
        workspaceId: 'ws-local-del',
        orderKey: 'a2',
        lastActivityAt: 1,
        localModel: { kind: 'cherry', modelId: otherClaude }
      },
      {
        id: 'session-native',
        name: 'Native',
        agentId: 'agent-local-del',
        workspaceId: 'ws-local-del',
        orderKey: 'a3',
        lastActivityAt: 1,
        localModel: { kind: 'native', modelId: 'gpt-4o' }
      }
    ])
    notifyDataApiDataChangeMock.mockClear()

    providerService.delete('openai-work')
    const trashed = await dbh.db.select().from(agentSessionTable)
    const trashedBySession = new Map(trashed.map((row) => [row.id, row.localModel]))
    expect(trashedBySession.get('session-work-1')).toEqual({ kind: 'cherry', modelId: workGpt4 })
    expect(trashedBySession.get('session-work-2')).toEqual({ kind: 'cherry', modelId: workOther })
    expect(notifyDataApiDataChangeMock).not.toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ endpoint: '/agent-sessions/:sessionId' })])
    )

    notifyDataApiDataChangeMock.mockClear()
    providerService.delete('openai-work', { permanent: true })

    expect(agentProviderService.getProjection('agent-local-del')).toMatchObject({
      enabled: true,
      sourceModelViaGateway: undefined,
      sourceModelId: undefined
    })
    const sessions = await dbh.db.select().from(agentSessionTable)
    const byId = new Map(sessions.map((row) => [row.id, row.localModel]))
    expect(byId.get('session-work-1')).toBeNull()
    expect(byId.get('session-work-2')).toBeNull()
    expect(byId.get('session-other-cherry')).toEqual({ kind: 'cherry', modelId: otherClaude })
    expect(byId.get('session-native')).toEqual({ kind: 'native', modelId: 'gpt-4o' })
    const notifiedSessionIds = notifyDataApiDataChangeMock.mock.calls
      .flatMap(([events]) => events)
      .filter((event: { endpoint: string }) => event.endpoint === '/agent-sessions/:sessionId')
      .flatMap((event: { entityIds?: string[] }) => event.entityIds ?? [])
    expect(notifiedSessionIds.sort()).toEqual(['session-work-1', 'session-work-2'])
  })

  it('requires a trashed provider before permanent deletion and preserves local data through trash and restore', async () => {
    const [providerOrderKey, modelOrderKey] = generateOrderKeySequence(2)
    const apiKeys = [{ id: 'local-key', key: 'synthetic-secret', isEnabled: true, label: 'Local' }]
    const endpointConfigs = { 'openai-chat-completions': { baseUrl: 'https://local.example.invalid' } }
    const providerSettings = { extraHeaders: { 'X-Local': 'kept' } }
    await dbh.db.insert(userProviderTable).values({
      providerId: 'local-custom',
      name: 'Local custom',
      orderKey: providerOrderKey,
      apiKeys,
      endpointConfigs,
      providerSettings,
      defaultChatEndpoint: 'openai-chat-completions',
      isEnabled: true
    })
    const modelId = createUniqueModelId('local-custom', 'local-model')
    await dbh.db.insert(userModelTable).values({
      id: modelId,
      providerId: 'local-custom',
      modelId: 'local-model',
      name: 'Local model',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      orderKey: modelOrderKey
    })

    expect(() => providerService.delete('local-custom', { permanent: true })).toThrow(/Recycle Bin/)
    expect(() => providerService.delete('local-custom', { permanent: true })).toThrow(/Recycle Bin/)
    expect(
      await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'local-custom'))
    ).toHaveLength(1)

    providerService.delete('local-custom')
    const [trashed] = await dbh.db
      .select()
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, 'local-custom'))
    expect(trashed).toMatchObject({
      deletedAt: expect.any(Number),
      isEnabled: false,
      apiKeys,
      endpointConfigs,
      providerSettings,
      defaultChatEndpoint: 'openai-chat-completions'
    })
    expect(await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, modelId))).toHaveLength(1)
    expect(() => providerService.delete('local-custom')).toThrow(/already in the Recycle Bin/)

    providerService.restore('local-custom')
    const [restored] = await dbh.db
      .select()
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, 'local-custom'))
    expect(restored).toMatchObject({
      deletedAt: null,
      isEnabled: false,
      apiKeys,
      endpointConfigs,
      providerSettings,
      defaultChatEndpoint: 'openai-chat-completions'
    })
    expect(await dbh.db.select().from(userModelTable).where(eq(userModelTable.id, modelId))).toHaveLength(1)
  })

  it('throws notFound when the provider row does not exist (no silent zero-row delete)', async () => {
    expect(() => providerService.delete('does-not-exist')).toThrow(/not found/i)
  })

  it('clears only assistant compression models owned by the deleted provider', async () => {
    const assistants: Assistant[] = []
    for (const [providerId, orderKey] of [
      ['openai', 'a0'],
      ['openai-work', 'a1']
    ]) {
      const modelId = createUniqueModelId(providerId, 'gpt-4o')
      await dbh.db.insert(userProviderTable).values({ providerId, name: providerId, orderKey })
      await dbh.db.insert(userModelTable).values({
        id: modelId,
        providerId,
        modelId: 'gpt-4o',
        presetModelId: 'gpt-4o',
        orderKey: 'a0'
      })
      assistants.push(
        assistantDataService.create({
          name: providerId,
          settings: { ...DEFAULT_ASSISTANT_SETTINGS, contextSettings: { compress: { modelId } } }
        })
      )
    }

    providerService.delete('openai-work')
    providerService.delete('openai-work', { permanent: true })

    expect(
      assistants.map(({ id }) => assistantDataService.getById(id).settings.contextSettings?.compress?.modelId)
    ).toEqual(['openai::gpt-4o', null])
  })

  describe('privacy redaction exemptions', () => {
    const key = 'feature.redaction.settings'
    const settings = {
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      exemptProviderIds: ['work', 'work-backup', 'openai'],
      exemptModelIds: ['work::chat', 'work::old::version', 'work-backup::chat', 'openai::chat', 'chat', 'work::']
    }
    const storedSettings = () => dbh.db.select().from(preferenceTable).where(eq(preferenceTable.key, key)).get()?.value

    beforeEach(() => {
      vi.mocked(application.get('PreferenceService').clearDeletedProviderExemptionsTx).mockImplementation(
        PreferenceService.prototype.clearDeletedProviderExemptionsTx
      )
      dbh.db
        .insert(userProviderTable)
        .values([
          { providerId: 'work', name: 'Work', orderKey: 'a0' },
          { providerId: 'openai', presetProviderId: 'openai', name: 'OpenAI', orderKey: 'a1' }
        ])
        .run()
      dbh.db.insert(preferenceTable).values({ scope: 'default', key, value: settings }).run()
      MockMainPreferenceServiceUtils.setPreferenceValue(key, settings)
    })

    afterEach(() => {
      vi.mocked(application.get('PreferenceService').clearDeletedProviderExemptionsTx).mockReset()
      MockMainPreferenceServiceUtils.resetMocks()
    })

    it('revokes only the deleted provider and its saved models even when no model rows remain', () => {
      const preferences = application.get('PreferenceService')
      MockMainPreferenceServiceUtils.setPreferenceValue(key, { ...settings, enabled: false })
      const published = vi.fn()
      preferences.subscribeChange(key, (value) => published(value, dbh.sqlite.inTransaction))

      providerService.delete('work')
      expect(storedSettings()).toEqual(settings)
      providerService.delete('work', { permanent: true })

      const expected = {
        ...settings,
        exemptProviderIds: ['work-backup', 'openai'],
        exemptModelIds: ['work-backup::chat', 'openai::chat', 'chat', 'work::']
      }
      expect(storedSettings()).toEqual(expected)
      expect(preferences.get(key)).toEqual(expected)
      expect(published).toHaveBeenCalledWith(expected, false)
    })

    it('preserves exemptions when the provider is protected', () => {
      expect(() => providerService.delete('openai')).toThrow(/Cannot delete preset provider/)
      expect(storedSettings()).toEqual(settings)
      expect(application.get('PreferenceService').get(key)).toEqual(settings)
    })

    it('rolls back the deletion without publishing changes if revoking exemptions fails', () => {
      const preferences = application.get('PreferenceService')
      const published = vi.fn()
      preferences.subscribeChange(key, published)
      providerService.delete('work')
      dbh.sqlite.exec(`CREATE TEMP TRIGGER reject_exemption_update BEFORE UPDATE ON preference
        BEGIN SELECT RAISE(ABORT, 'exemption update failed'); END`)
      try {
        expect(() => providerService.delete('work', { permanent: true })).toThrow('exemption update failed')
        const provider = dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'work')).get()
        expect(provider).toBeDefined()
        expect(storedSettings()).toEqual(settings)
        expect(preferences.get(key)).toEqual(settings)
        expect(published).not.toHaveBeenCalled()
      } finally {
        dbh.sqlite.exec('DROP TRIGGER reject_exemption_update')
      }
    })
  })

  it('clears the saved compression model preference atomically and syncs PreferenceService when deleting its provider', async () => {
    const [openaiWorkOrderKey, gpt4oOrderKey] = generateOrderKeySequence(2)
    await dbh.db.insert(userProviderTable).values({
      providerId: 'openai-work',
      presetProviderId: 'openai',
      name: 'OpenAI Work',
      orderKey: openaiWorkOrderKey
    })
    const targetModelId = createUniqueModelId('openai-work', 'gpt-4o')
    await dbh.db.insert(userModelTable).values({
      id: targetModelId,
      providerId: 'openai-work',
      modelId: 'gpt-4o',
      name: 'GPT-4o',
      capabilities: [],
      supportsStreaming: true,
      orderKey: gpt4oOrderKey
    })
    await dbh.db.insert(preferenceTable).values({
      scope: 'default',
      key: 'chat.context_settings.compress.model_id',
      value: targetModelId
    })

    const syncCommittedValue = vi
      .spyOn(application.get('PreferenceService'), 'syncCommittedValue')
      .mockResolvedValue(undefined)
    providerService.delete('openai-work')
    providerService.delete('openai-work', { permanent: true })

    const row = dbh.db
      .select({ value: preferenceTable.value })
      .from(preferenceTable)
      .where(eq(preferenceTable.key, 'chat.context_settings.compress.model_id'))
      .get()
    expect(row?.value).toBeNull()
    expect(syncCommittedValue).toHaveBeenCalledTimes(1)
    expect(syncCommittedValue).toHaveBeenCalledWith('chat.context_settings.compress.model_id', null)
  })

  it('clears the saved painting model preference atomically and syncs PreferenceService when deleting its provider', async () => {
    const [dashscopeWorkOrderKey, paintingModelOrderKey] = generateOrderKeySequence(2)
    await dbh.db.insert(userProviderTable).values({
      providerId: 'dashscope-work',
      presetProviderId: 'dashscope',
      name: 'DashScope Work',
      orderKey: dashscopeWorkOrderKey
    })
    const targetModelId = createUniqueModelId('dashscope-work', 'qwen-image-3.0-pro')
    await dbh.db.insert(userModelTable).values({
      id: targetModelId,
      providerId: 'dashscope-work',
      modelId: 'qwen-image-3.0-pro',
      name: 'Qwen Image 3.0 Pro',
      capabilities: [],
      supportsStreaming: false,
      orderKey: paintingModelOrderKey
    })
    await dbh.db.insert(preferenceTable).values({
      scope: 'default',
      key: 'feature.paintings.default_model_id',
      value: targetModelId
    })

    const syncCommittedValue = vi
      .spyOn(application.get('PreferenceService'), 'syncCommittedValue')
      .mockResolvedValue(undefined)
    providerService.delete('dashscope-work')
    providerService.delete('dashscope-work', { permanent: true })

    const row = dbh.db
      .select({ value: preferenceTable.value })
      .from(preferenceTable)
      .where(eq(preferenceTable.key, 'feature.paintings.default_model_id'))
      .get()
    expect(row?.value).toBeNull()
    expect(syncCommittedValue).toHaveBeenCalledTimes(1)
    expect(syncCommittedValue).toHaveBeenCalledWith('feature.paintings.default_model_id', null)
  })

  it('leaves the saved painting model preference untouched when deleting an unrelated provider', async () => {
    const [workOrderKey, otherOrderKey, modelOrderKey] = generateOrderKeySequence(3)
    await dbh.db.insert(userProviderTable).values([
      { providerId: 'dashscope-work', presetProviderId: 'dashscope', name: 'DashScope Work', orderKey: workOrderKey },
      { providerId: 'openai-work', presetProviderId: 'openai', name: 'OpenAI Work', orderKey: otherOrderKey }
    ])
    const keptModelId = createUniqueModelId('openai-work', 'dall-e-3')
    await dbh.db.insert(userModelTable).values({
      id: keptModelId,
      providerId: 'openai-work',
      modelId: 'dall-e-3',
      name: 'DALL-E 3',
      capabilities: [],
      supportsStreaming: false,
      orderKey: modelOrderKey
    })
    await dbh.db.insert(preferenceTable).values({
      scope: 'default',
      key: 'feature.paintings.default_model_id',
      value: keptModelId
    })

    const syncCommittedValue = vi
      .spyOn(application.get('PreferenceService'), 'syncCommittedValue')
      .mockResolvedValue(undefined)
    providerService.delete('dashscope-work')

    const row = dbh.db
      .select({ value: preferenceTable.value })
      .from(preferenceTable)
      .where(eq(preferenceTable.key, 'feature.paintings.default_model_id'))
      .get()
    expect(row?.value).toBe(keptModelId)
    expect(syncCommittedValue).not.toHaveBeenCalled()
  })

  it('leaves the saved painting model preference untouched when provider deletion is blocked by a default model', async () => {
    const [providerOrderKey, chatOrderKey, paintingOrderKey] = generateOrderKeySequence(3)
    const chatModelId = createUniqueModelId('dashscope-work', 'qwen-max')
    const paintingModelId = createUniqueModelId('dashscope-work', 'qwen-image-3.0-pro')
    await dbh.db.insert(userProviderTable).values({
      providerId: 'dashscope-work',
      presetProviderId: 'dashscope',
      name: 'DashScope Work',
      orderKey: providerOrderKey
    })
    await dbh.db.insert(userModelTable).values([
      {
        id: chatModelId,
        providerId: 'dashscope-work',
        modelId: 'qwen-max',
        name: 'Qwen Max',
        capabilities: [],
        supportsStreaming: true,
        orderKey: chatOrderKey
      },
      {
        id: paintingModelId,
        providerId: 'dashscope-work',
        modelId: 'qwen-image-3.0-pro',
        name: 'Qwen Image 3.0 Pro',
        capabilities: [],
        supportsStreaming: false,
        orderKey: paintingOrderKey
      }
    ])
    await dbh.db.insert(preferenceTable).values({
      scope: 'default',
      key: 'feature.paintings.default_model_id',
      value: paintingModelId
    })

    const preferences = application.get('PreferenceService')
    const previousChatDefault = preferences.get('chat.default_model_id')
    const syncCommittedValue = vi.spyOn(preferences, 'syncCommittedValue').mockResolvedValue(undefined)
    try {
      await preferences.set('chat.default_model_id', chatModelId)
      expect(() => providerService.delete('dashscope-work')).toThrow(/default model/)

      const row = dbh.db
        .select({ value: preferenceTable.value })
        .from(preferenceTable)
        .where(eq(preferenceTable.key, 'feature.paintings.default_model_id'))
        .get()
      expect(row?.value).toBe(paintingModelId)
      expect(syncCommittedValue).not.toHaveBeenCalled()
    } finally {
      await preferences.set('chat.default_model_id', previousChatDefault)
    }
  })
})
