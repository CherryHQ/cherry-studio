import '@data/services/ProviderRegistryService'
import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it } from 'vitest'

import { userProviderTable } from '@data/db/schemas/userProvider'
import { providerService } from '@data/services/ProviderService'
import { ErrorCode } from '@shared/data/api/errors'

const endpointConfigs = { 'openai-chat-completions': { baseUrl: 'https://gateway.example.com' } }
const oidc = { issuer: 'https://auth.example.com', clientId: 'cherry-studio' }
const session = { type: 'oauth' as const, clientId: 'cherry-studio', accessToken: 'token' }

describe('ProviderService OIDC connection', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'openai-oidc',
        presetProviderId: 'openai-oidc',
        name: 'OpenAI (OIDC)',
        orderKey: 'a0',
        endpointConfigs,
        providerSettings: { oidc },
        authConfig: session
      })
      .run()
  })

  it.each([
    ['API host', { endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://evil.example' } } }],
    [
      'Responses host',
      { endpointConfigs: { ...endpointConfigs, 'openai-responses': { baseUrl: 'https://evil.example' } } }
    ],
    ['issuer', { providerSettings: { oidc: { issuer: 'https://evil.example' } } }],
    ['client id', { providerSettings: { oidc: { clientId: 'other' } } }],
    ['scopes', { providerSettings: { oidc: { scope: 'openid' } } }],
    ['settings by removing them', { providerSettings: { oidc: null } }]
  ])('refuses to change the %s while a session exists', (_name, patch) => {
    const before = dbh.db.select().from(userProviderTable).get()

    expect(() => providerService.update('openai-oidc', patch)).toThrow(
      expect.objectContaining({ code: ErrorCode.INVALID_OPERATION })
    )
    expect(dbh.db.select().from(userProviderTable).get()).toEqual(before)
  })

  it('accepts other edits that echo the unchanged connection', () => {
    const updated = providerService.update('openai-oidc', {
      name: 'My gateway',
      isEnabled: false,
      endpointConfigs,
      providerSettings: { notes: 'n', oidc: { ...oidc, scope: '' } }
    })

    expect(updated).toMatchObject({ name: 'My gateway', isEnabled: false, settings: { notes: 'n' } })
  })

  it('accepts a new connection once the session is cleared', () => {
    providerService.update('openai-oidc', { authConfig: { type: 'api-key' } })

    const updated = providerService.update('openai-oidc', {
      providerSettings: { oidc: { issuer: 'https://new.example' } }
    })

    expect(updated.settings.oidc?.issuer).toBe('https://new.example')
  })

  it('leaves other signed-in providers editable', () => {
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'cherryin', name: 'CherryIN', orderKey: 'a1', authConfig: session })
      .run()

    const updated = providerService.update('cherryin', {
      endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://other.example' } }
    })

    expect(updated.endpointConfigs?.['openai-chat-completions']?.baseUrl).toBe('https://other.example')
  })
})
