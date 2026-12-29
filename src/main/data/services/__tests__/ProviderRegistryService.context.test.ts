import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { modelHandlers } from '@data/api/handlers/models'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { mergePresetModel, providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { isAudioModel, isVideoModel, isVisionModel } from '@shared/utils/model'

import nvidiaLiveModels from '../../../../../packages/provider-registry/src/__tests__/fixtures/nvidia-live-models.json'

describe('ProviderRegistryService explicit provider context', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    const getPath = vi.mocked(application.getPath).getMockImplementation()
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) =>
      key === 'feature.provider_registry.data' && filename
        ? resolve(process.cwd(), 'packages/provider-registry/data', filename)
        : key === 'app.root'
          ? resolve(process.cwd(), filename ?? '')
          : (getPath?.(key, filename) ?? `/mock/${key}`)
    )
    providerRegistryService.clearCache()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    providerRegistryService.clearCache()
  })

  it('uses the supplied provider identity even when persisted identity differs and global DB is unavailable', () => {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'relay',
        presetProviderId: 'openai',
        name: 'Relay',
        orderKey: 'a0'
      })
      .run()
    vi.spyOn(application.get('DbService'), 'getDb').mockImplementation(() => {
      throw new Error('Database is not initialized')
    })

    const result = providerRegistryService.resolveModel(
      { id: 'relay', presetProviderId: 'groq', defaultChatEndpoint: 'openai-chat-completions' },
      'gpt-oss-120b'
    )

    expect(result.reasoningProfile.support?.controls).toEqual([{ kind: 'effort', values: ['low', 'medium', 'high'] }])
    expect(result.serviceTierControl).toMatchObject({
      default: 'standard',
      options: ['standard', 'auto', 'fast', 'flex']
    })
  })

  it('keeps an explicitly custom provider free of preset overrides without querying the database', () => {
    vi.spyOn(application.get('DbService'), 'getDb').mockImplementation(() => {
      throw new Error('Database is not initialized')
    })

    const result = providerRegistryService.resolveModel(
      { id: 'groq', presetProviderId: null, defaultChatEndpoint: 'openai-chat-completions' },
      'gpt-oss-120b'
    )

    expect(result.presetModel).not.toBeNull()
    expect(result.registryOverride).toBeNull()
    expect(result.serviceTierControl).toBeUndefined()
  })

  it('resolves caller-owned provider changes inside a transaction without falling back to global DB', () => {
    vi.spyOn(application.get('DbService'), 'getDb').mockImplementation(() => {
      throw new Error('Database is not initialized')
    })

    const result = dbh.db.transaction((tx) => {
      tx.insert(userProviderTable)
        .values({
          providerId: 'startup-groq',
          presetProviderId: 'groq',
          name: 'Startup Groq',
          orderKey: 'a0'
        })
        .run()
      const contexts = providerService.getReasoningContextsByProviderIdsTx(tx, ['startup-groq', 'missing'])
      expect(contexts.has('missing')).toBe(false)
      const context = contexts.get('startup-groq')
      if (!context) throw new Error('Provider context was not loaded from the transaction')
      return providerRegistryService.resolveModel(context, 'gpt-oss-120b')
    })

    expect(result.serviceTierControl).toMatchObject({
      default: 'standard',
      options: ['standard', 'auto', 'fast', 'flex']
    })
  })

  it('resolves AMD GPU Cloud models with the limits and inputs AMD serves', () => {
    const context = {
      id: 'radeon-cloud',
      presetProviderId: 'radeon-cloud',
      defaultChatEndpoint: 'openai-chat-completions'
    } as const
    const resolveServed = (apiModelId: string) => {
      const { presetModel, registryOverride, reasoningProfile } = providerRegistryService.resolveModel(
        context,
        apiModelId
      )
      if (!presetModel) throw new Error(`${apiModelId} did not match the registry`)
      return mergePresetModel(
        presetModel,
        registryOverride,
        context.id,
        reasoningProfile.wire,
        reasoningProfile.support
      )
    }

    // The creators' hosted APIs take about 1M tokens; AMD's deployments of these models take fewer.
    expect(resolveServed('Qwen3.8-27B').contextWindow).toBe(262144)
    expect(resolveServed('GLM-5.3-Flash').contextWindow).toBe(262144)
    expect(resolveServed('Inkling-2-Mini')).toMatchObject({ contextWindow: 131072, maxOutputTokens: 32768 })

    const flashNext = resolveServed('Qwen3.8-Flash-Next')
    expect(flashNext.contextWindow).toBe(262144)
    expect(isVisionModel(flashNext)).toBe(false)
    expect(isAudioModel(resolveServed('MiMo-V2.6-Flash'))).toBe(false)

    const miniCpm = resolveServed('MiniCPM-V-4.7-1B')
    expect(miniCpm).toMatchObject({ name: 'MiniCPM-V 4.7 1B', contextWindow: 200000, maxOutputTokens: 32768 })
    expect(miniCpm.capabilities).toContain('function-call')
    expect(isVisionModel(miniCpm)).toBe(true)
  })

  it('resolves AMD Token Lab models with the inputs Token Lab accepts and no monetary price', () => {
    const context = {
      id: 'amd-tokenlab',
      presetProviderId: 'amd-tokenlab',
      defaultChatEndpoint: 'openai-chat-completions'
    } as const
    const resolveServed = (apiModelId: string) => {
      const { presetModel, registryOverride, reasoningProfile } = providerRegistryService.resolveModel(
        context,
        apiModelId
      )
      if (!presetModel) throw new Error(`${apiModelId} did not match the registry`)
      return mergePresetModel(
        presetModel,
        registryOverride,
        context.id,
        reasoningProfile.wire,
        reasoningProfile.support
      )
    }

    for (const apiModelId of ['Qwen3.8-27B', 'Gemma-4-31B-IT', 'Qwen4-35B-A3B']) {
      const model = resolveServed(apiModelId)
      expect(isVideoModel(model)).toBe(false)
      expect(isVisionModel(model)).toBe(true)
      expect(model.inputModalities).toEqual(['text', 'image'])
    }

    for (const apiModelId of ['MiniCPM-V-4.7-35B-A3B', 'MiniCPM-V-4.7-1B', 'MiniCPM5-2B', 'Qwen4-35B-A3B']) {
      expect(resolveServed(apiModelId).capabilities).toContain('structured-output')
    }

    const qwen4 = resolveServed('Qwen4-35B-A3B')
    expect(qwen4).toMatchObject({ contextWindow: 1048576, maxOutputTokens: 262144 })
    expect(qwen4.capabilities).toEqual(expect.arrayContaining(['function-call', 'reasoning']))
    expect(qwen4.reasoning?.selectableEfforts).toEqual(['none', 'low', 'high', 'xhigh'])

    const free = { perMillionTokens: 0, currency: 'USD' }
    for (const apiModelId of [
      'DeepSeek-V4.1-Flash',
      'DeepSeek-V4-Flash',
      'Qwen3.8-27B',
      'Qwen4-35B-A3B',
      'Gemma-4-31B-IT',
      'MiniCPM-V-4.7-35B-A3B',
      'MiniCPM-V-4.7-1B',
      'MiniCPM5-2B'
    ]) {
      expect(resolveServed(apiModelId).pricing).toEqual({
        input: free,
        output: free,
        cacheRead: free,
        cacheWrite: free
      })
    }
  })

  it('resolves every live NVIDIA model to a preset and lists exactly the served models', async () => {
    const context = {
      id: 'nvidia',
      presetProviderId: 'nvidia',
      defaultChatEndpoint: 'openai-chat-completions'
    } as const
    // Shared fixture (packages/provider-registry tests): live list verified
    // against `GET /v1/models` on 2026-12-28. Decision-endpoint models stay
    // resolvable via creator entries but are not offered as chat presets.
    const liveModelIds: readonly string[] = nvidiaLiveModels.liveModelIds
    const decisionModelIds: readonly string[] = nvidiaLiveModels.decisionModelIds
    const resolveServed = (apiModelId: string) => {
      const { presetModel, registryOverride, reasoningProfile } = providerRegistryService.resolveModel(
        context,
        apiModelId
      )
      if (!presetModel) throw new Error(`${apiModelId} did not match the registry`)
      return {
        presetModel,
        merged: mergePresetModel(
          presetModel,
          registryOverride,
          context.id,
          reasoningProfile.wire,
          reasoningProfile.support
        )
      }
    }

    for (const apiModelId of liveModelIds) {
      expect(resolveServed(apiModelId).presetModel.id).toBeTruthy()
    }

    const cosmos = resolveServed('nvidia/cosmos-reason2-8b')
    expect(cosmos.merged).toMatchObject({ name: 'Cosmos Reason2 8B', contextWindow: 256000 })
    expect(cosmos.merged.capabilities).toContain('reasoning')
    expect(isVisionModel(cosmos.merged)).toBe(true)
    // The chat transport cannot deliver video parts to this host, so no
    // NVIDIA offer may advertise video input — including offers whose base
    // models claim video intrinsically (Qwen4, Kimi, GLM, MiniMax, Step,
    // Nemotron Super VL / Nano Omni) and the video-only detector. The
    // detector's only documented input is video, so its offer falls back to
    // the text claim released v5 clients honor (never an empty list).
    expect(isVideoModel(cosmos.merged)).toBe(false)
    expect(cosmos.merged.inputModalities).toEqual(['text', 'image'])
    for (const apiModelId of [
      'qwen/qwen4-35b-a3b',
      'moonshotai/kimi-k3.1-pro',
      'minimaxai/minimax-m3.1-flash',
      'z-ai/glm-5.3-flash',
      'stepfun-ai/step-5-preview',
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
      'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'
    ]) {
      const { merged } = resolveServed(apiModelId)
      expect(isVideoModel(merged), apiModelId).toBe(false)
      expect(merged.capabilities, apiModelId).not.toContain('video-recognition')
      expect(merged.inputModalities, apiModelId).not.toContain('video')
    }
    // Nano Omni keeps its audio claim; only video is undeliverable here.
    expect(resolveServed('nvidia/nemotron-3-nano-omni-30b-a3b-reasoning').merged.inputModalities).toEqual([
      'text',
      'image',
      'audio'
    ])
    const detector = resolveServed('nvidia/ai-synthetic-video-detector')
    expect(isVideoModel(detector.merged)).toBe(false)
    expect(detector.merged.inputModalities).toEqual(['text'])
    expect(detector.merged.capabilities).not.toContain('video-recognition')
    expect(detector.merged.capabilities).not.toContain('file-input')

    // The hosted endpoint is free; $0 override pricing must not leak the base
    // models' paid rates from other providers (#28198 review).
    for (const apiModelId of [
      'moonshotai/kimi-k3.1-pro',
      'nvidia/nemotron-3-ultra-550b-a55b',
      'z-ai/glm-5.3-flash',
      'google/gemma-3-12b-it',
      'qwen/qwen4-35b-a3b'
    ]) {
      const { merged } = resolveServed(apiModelId)
      expect(merged.pricing?.input?.perMillionTokens).toBe(0)
      expect(merged.pricing?.output?.perMillionTokens).toBe(0)
    }

    const listed = providerRegistryService.listProviderRegistryModels({
      providerId: 'nvidia',
      presetProviderId: 'nvidia'
    })
    expect(listed.map((model) => model.apiModelId).sort()).toEqual(
      liveModelIds.filter((id) => !decisionModelIds.includes(id)).sort()
    )
    // Regression for #28198: a live id with an exact catalog entry must keep its preset link.
    expect(listed.find((model) => model.apiModelId === 'nvidia/cosmos-reason2-8b')?.presetModelId).toBe(
      'cosmos-reason2-8b'
    )

    // The listing assigns that link during projection, so also prove the
    // reported `preset_model_id = NULL` symptom is gone on the real creation
    // path (model handler -> ModelService.create -> persisted row).
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'nvidia', presetProviderId: 'nvidia', name: 'NVIDIA', orderKey: 'a0' })
      .run()
    // Earlier tests in this file stub the global DB away; point it back at the test DB for creation.
    vi.spyOn(application.get('DbService'), 'getDb').mockImplementation(() => dbh.db)
    await modelHandlers['/models'].POST({
      body: [{ providerId: 'nvidia', modelId: 'nvidia/cosmos-reason2-8b', name: 'Cosmos Reason2 8B' }]
    })
    const rows = dbh.db.select().from(userModelTable).all()
    expect(rows.find((row) => row.modelId === 'nvidia/cosmos-reason2-8b')?.presetModelId).toBe('cosmos-reason2-8b')
  })
})
