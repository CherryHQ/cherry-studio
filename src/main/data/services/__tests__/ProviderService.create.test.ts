// Load the sibling so it self-registers in the data-service registry (prod loads it via its DataApi handler).
import '@data/services/ProviderRegistryService'
import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'

import { userProviderTable } from '@data/db/schemas/userProvider'
import { providerService } from '@data/services/ProviderService'
import { ErrorCode } from '@shared/data/api/errors'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

// Stub the registry loader so the preset lookup returns a minimal CherryIN row
// (its gemini / OpenAI endpoints tagged `cherryin`) without reading the
// shipped providers.json, whose path is mocked away in the test harness.
vi.mock('@cherrystudio/provider-registry/node', () => {
  class RegistryLoader {
    loadProviders() {
      return [
        {
          id: 'cherryin',
          endpointConfigs: {
            'google-generate-content': { adapterFamily: 'cherryin', baseUrl: 'https://open.cherryin.net' },
            'openai-responses': { adapterFamily: 'cherryin', baseUrl: 'https://open.cherryin.net' },
            'openai-chat-completions': { adapterFamily: 'cherryin', baseUrl: 'https://open.cherryin.net' }
          },
          defaultChatEndpoint: 'openai-chat-completions'
        }
      ]
    }
    loadModels() {
      return []
    }
    loadProviderModels() {
      return []
    }
    findModel() {
      return null
    }
    findOverride() {
      return null
    }
  }
  return { RegistryLoader }
})

describe('ProviderService.create — endpoint config overrides', () => {
  const dbh = setupTestDatabase({ vault: true })

  it.each([
    { providerId: 'github', presetProviderId: undefined },
    { providerId: 'github-copy', presetProviderId: 'github' },
    { providerId: 'yi', presetProviderId: undefined },
    { providerId: 'yi-copy', presetProviderId: 'yi' },
    { providerId: 'hunyuan', presetProviderId: undefined },
    { providerId: 'hunyuan-copy', presetProviderId: 'hunyuan' },
    { providerId: 'tencent-cloud-ti', presetProviderId: undefined },
    { providerId: 'tencent-cloud-ti-copy', presetProviderId: 'tencent-cloud-ti' }
  ])('rejects creation of a retired provider identity ($providerId)', ({ providerId, presetProviderId }) => {
    expect(() =>
      providerService.create({
        providerId,
        presetProviderId,
        name: 'Retired provider'
      })
    ).toThrowError(expect.objectContaining({ code: ErrorCode.INVALID_OPERATION }))
  })

  it('rejects a provider id containing "~" (reserved for readable gateway slugs)', () => {
    expect(() =>
      providerService.create({
        providerId: 'work~fae1d7524c88412092424968c74847b2',
        name: 'Claimant'
      })
    ).toThrowError(expect.objectContaining({ code: ErrorCode.INVALID_OPERATION }))
  })

  it('resolves adapterFamily from the preset for a preset-derived instance (custom CherryIN host)', async () => {
    // Mirrors the "add CherryIN instance" flow: user-entered baseUrls only, no
    // adapterFamily. Without read-time resolution the gemini endpoint resolves
    // to openai-compatible and image generation POSTs to /v1/images/generations.
    const created = providerService.create({
      providerId: 'cherryin-express',
      presetProviderId: 'cherryin',
      name: 'CherryIn Express',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://express-ent-admin.cherryin.ai' },
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://express-ent-admin.cherryin.ai/v1beta' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://express-ent-admin.cherryin.ai' }
      }
    })

    // baseUrls are preserved; adapterFamily is derived.
    expect(created.endpointConfigs?.[ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]).toEqual({
      baseUrl: 'https://express-ent-admin.cherryin.ai/v1beta',
      adapterFamily: 'cherryin'
    })
    expect(created.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.adapterFamily).toBe('cherryin')
    expect(created.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_RESPONSES]?.adapterFamily).toBe('cherryin')

    // The row persists only the user-owned override shape — adapterFamily is
    // registry-owned and supplied at read time, never frozen into the row.
    const [row] = await dbh.db
      .select()
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, 'cherryin-express'))
    expect(row.endpointConfigs?.[ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]).toEqual({
      baseUrl: 'https://express-ent-admin.cherryin.ai/v1beta'
    })
    expect(row.defaultChatEndpoint).toBeNull()
  })

  it('lists provider identities for every available provider, including disabled ones, without retired rows', () => {
    dbh.db
      .insert(userProviderTable)
      .values([
        { providerId: 'openai', name: 'OpenAI', orderKey: 'a0', isEnabled: true },
        { providerId: 'fae1d752-4c88-4120-9242-4968c74847b2', name: 'Work', orderKey: 'a1', isEnabled: false },
        { providerId: 'github', name: 'GitHub', orderKey: 'a2', isEnabled: true }
      ])
      .run()

    expect(providerService.listProviderIdentities()).toEqual(
      expect.arrayContaining([
        { id: 'openai', name: 'OpenAI', presetProviderId: undefined },
        { id: 'fae1d752-4c88-4120-9242-4968c74847b2', name: 'Work', presetProviderId: undefined }
      ])
    )
    expect(providerService.listProviderIdentities().map(({ id }) => id)).not.toContain('github')
  })

  it('defaults endpoint families for a preset-less custom provider', async () => {
    const created = providerService.create({
      providerId: 'custom-relay',
      name: 'Custom Relay',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://relay.example.com' },
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example.com' }
      }
    })

    // No preset → endpoint-type defaults for both public baseUrl-only writes.
    expect(created.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.adapterFamily).toBe('anthropic')
    expect(created.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.adapterFamily).toBe('openai-compatible')
  })
})
