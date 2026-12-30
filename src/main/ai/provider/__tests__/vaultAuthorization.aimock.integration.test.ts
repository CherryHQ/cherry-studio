import { randomUUID } from 'node:crypto'

import { startAimockServer } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { net } from 'electron'
import { expect, it, vi } from 'vitest'

import { userProviderTable } from '@data/db/schemas/userProvider'
import '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { makeModel } from '@main/ai/__tests__/fixtures/model'
import { Agent } from '@main/ai/runtime/aiSdk/Agent'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { isVaultRef } from '@shared/utils/vault'

import { resolveProviderAiSdkConfig } from '../config'

const database = setupTestDatabase({ vault: true })

it('sends the decrypted provider key in Authorization while SQLite holds a vault reference', async ({
  onTestFinished
}) => {
  const key = randomUUID()
  // The request journal redacts Authorization. Let aimock verify the key before it serves the fixture.
  const server = await startAimockServer({ auth: { apiKeys: [key] } })
  onTestFinished(() => server.close())
  vi.mocked(net.fetch).mockImplementation(globalThis.fetch)
  onTestFinished(() => {
    vi.mocked(net.fetch).mockReset()
  })

  const endpoint = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  const provider = providerService.create({
    providerId: 'vault-aimock',
    name: 'Vault aimock',
    defaultChatEndpoint: endpoint,
    endpointConfigs: { [endpoint]: { baseUrl: server.baseUrl } },
    apiKeys: [{ id: 'fixture', key, isEnabled: true }]
  })
  const row = database.db.select().from(userProviderTable).get()
  expect(isVaultRef(row?.apiKeys?.[0].key)).toBe(true)

  const modelId = 'vault-test'
  server.on({ model: modelId }, { content: 'OK' })
  const model = makeModel({
    id: `${provider.id}::${modelId}`,
    providerId: provider.id,
    apiModelId: modelId,
    endpointTypes: [endpoint]
  })
  const { config } = await resolveProviderAiSdkConfig(provider, model)
  const agent = new Agent({ ...config, modelId, messageId: 'answer', options: { maxRetries: 0 } })
  const result = await agent.generate({ prompt: 'Hello' }, new AbortController().signal, 'generate')
  expect(result.text).toBe('OK')
  expect(server.requests[0].headers.authorization).toBeDefined()
})
