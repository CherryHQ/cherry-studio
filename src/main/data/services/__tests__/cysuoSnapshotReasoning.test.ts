import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { isJSONObject } from '@ai-sdk/provider'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getVersion: () => '2.2.6' } }))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

import { application } from '@application'
import { bundledCatalog } from '@cherrystudio/provider-registry/data'
import { REGISTRY_SCHEMA_VERSION } from '@cherrystudio/provider-registry/node'
import { encodeReasoningInvocation, resolveReasoningInvocation } from '@main/ai/utils/reasoningSerializers'

import { mergePresetModel, providerRegistryService } from '../ProviderRegistryService'
import { resolveRegistryPaths } from '../utils/registryDataPaths'

const bundledData = new URL('../../../../../packages/provider-registry/data/', import.meta.url)
const context = { id: 'cysuo', presetProviderId: 'cysuo', defaultChatEndpoint: 'openai-chat-completions' as const }
let overrideDir: string

beforeEach(() => {
  overrideDir = mkdtempSync(join(tmpdir(), 'cysuo-snapshot-'))
  const models = bundledCatalog.models.models.filter((model) =>
    ['deepseek-v4-pro', 'deepseek-v4-flash'].includes(model.id)
  )
  writeFileSync(join(overrideDir, 'models.json'), JSON.stringify({ version: 'snapshot-models', models }))
  // Published revision 140 contains no Cysuo offers; reproduce that active snapshot.
  writeFileSync(
    join(overrideDir, 'provider-models.json'),
    JSON.stringify({ version: 'snapshot-offers', overrides: [] })
  )
  writeFileSync(
    join(overrideDir, 'manifest.json'),
    JSON.stringify({
      minAppVersion: '2.1.11',
      sourceAppVersion: '2.2.6',
      revision: 140,
      schemaVersion: REGISTRY_SCHEMA_VERSION,
      files: { 'models.json': 'snapshot-models', 'provider-models.json': 'snapshot-offers' }
    })
  )
  vi.spyOn(application, 'getPath').mockImplementation((key, filename = '') =>
    key === 'feature.provider_registry.override'
      ? join(overrideDir, filename)
      : fileURLToPath(new URL(filename, bundledData))
  )
  providerRegistryService.clearCache()
})

afterEach(() => {
  providerRegistryService.clearCache()
  vi.restoreAllMocks()
  rmSync(overrideDir, { recursive: true, force: true })
})

async function requestBody(apiModelId: string, selection: 'none' | 'medium') {
  const resolved = providerRegistryService.resolveModel(context, apiModelId)
  const { presetModel, registryOverride, reasoningProfile } = resolved
  if (!presetModel) throw new Error(`Missing ${apiModelId} preset`)
  const model = {
    ...mergePresetModel(presetModel, registryOverride, 'cysuo', reasoningProfile.wire, reasoningProfile.support),
    apiModelId,
    presetModelId: presetModel.id
  }
  const requestProfile = providerRegistryService.resolveReasoningProfile(context, model, 'openai-chat-completions')
  const options = encodeReasoningInvocation(
    resolveReasoningInvocation({ selection, model, profile: requestProfile.wire })
  )
  assert(isJSONObject(options))
  let body: Record<string, unknown> = {}
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    body = JSON.parse(String(init?.body))
    return new Response(
      JSON.stringify({
        id: 'chat_test',
        object: 'chat.completion',
        created: 0,
        model: apiModelId,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      }),
      { headers: { 'content-type': 'application/json' } }
    )
  }
  await createOpenAICompatible({ apiKey: 'test', baseURL: 'https://api.cysuo.com/v1', name: 'cysuo', fetch })(
    apiModelId
  ).doGenerate({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
    maxOutputTokens: 128,
    providerOptions: { cysuo: options }
  })
  return { body, registryOverride, requestProfile }
}

describe('Cysuo reasoning with compatible revision 140 active', () => {
  it('keeps bundled Pro and Flash contracts for request-time connection checks', async () => {
    expect(resolveRegistryPaths().providerModels).toBe(join(overrideDir, 'provider-models.json'))
    for (const id of ['deepseek-v4-pro', 'deepseek-v4-flash-0731']) {
      const { body, registryOverride, requestProfile } = await requestBody(id, 'none')
      expect(registryOverride?.providerId).toBe('cysuo')
      expect(requestProfile.wire.disabled).not.toBe(true)
      expect(body.model).toBe(id)
      expect(body.thinking).toEqual({ type: 'disabled' })
      expect(body.reasoning_effort).toBeUndefined()
    }
    const { body } = await requestBody('deepseek-v4-pro', 'medium')
    expect(body.reasoning_effort).toBe('medium')
    expect(body.thinking).toBeUndefined()
  })
})
