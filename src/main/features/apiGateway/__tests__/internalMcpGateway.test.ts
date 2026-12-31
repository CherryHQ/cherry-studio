import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, describe, expect, it } from 'vitest'

import { InternalMcpGatewayRegistry } from '@main/ai/mcp/gateway/InternalMcpGatewayRegistry'
import type { SessionMcpCapabilityProvider } from '@main/ai/mcp/gateway/types'

import type { InternalCredentialScope } from '../ApiGatewayService'
import { buildApp } from '../app'
import { OPENAPI_PATH } from '../openapiDocs'

describe('Internal Session MCP Gateway HTTP routes', () => {
  const disposables: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (disposables.length) {
      await disposables.pop()!()
    }
    MockApplicationUtils.resetServices()
  })

  function setupMockGateway(scopes: Map<string, InternalCredentialScope>, internalKey: string) {
    const fakeService = {
      isInternalRequest: (headers: Headers) => {
        const auth = headers.get('authorization')
        const token = auth?.replace(/^Bearer\s+/i, '').trim()
        return Boolean(token && (token === internalKey || scopes.has(token)))
      },
      getCredentialScope: (headers: Headers) => {
        const auth = headers.get('authorization')
        const token = auth?.replace(/^Bearer\s+/i, '').trim()
        return token ? scopes.get(token) : undefined
      }
    }
    MockApplicationUtils.setService('ApiGatewayService', fakeService)
    MockApplicationUtils.setService('PreferenceService', {
      get: (key: string) => {
        if (key === 'feature.api_gateway.enabled') return false
        if (key === 'feature.api_gateway.api_key') return 'public-test-key'
        return undefined
      }
    })
  }

  it('isolates /v1/internal/mcp/:leaseId to matching mcp-session tokens on the internal surface only', async () => {
    const scopes = new Map<string, InternalCredentialScope>()
    const internalKey = 'cs-internal-unscoped'
    const modelToken = 'cs-internal-model-token'
    const mcpTokenA = 'cs-internal-mcp-a'
    const mcpTokenB = 'cs-internal-mcp-b'

    scopes.set(modelToken, { kind: 'model', paths: ['/v1/messages'], model: 'openai/gpt-4o-mini' })
    setupMockGateway(scopes, internalKey)

    const registry = new InternalMcpGatewayRegistry({
      createScopedCredential: async (scope) => {
        const key = scope.agentSessionId === 'sA' ? mcpTokenA : mcpTokenB
        scopes.set(key, scope)
        return { baseUrl: 'http://127.0.0.1:0', apiKey: key, dispose: () => scopes.delete(key) }
      }
    })
    disposables.push(() => registry.closeAll())

    const provider: SessionMcpCapabilityProvider = {
      id: 'stub',
      hasPotentialTools: () => true,
      listTools: async () => [],
      callTool: async () => ({ content: [] })
    }
    const leaseA = (await registry.issueLease({
      sessionId: 'sA',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      providers: [provider]
    }))!
    const leaseB = (await registry.issueLease({
      sessionId: 'sB',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      providers: [provider]
    }))!

    const internalApp = buildApp({ surface: 'internal', internalMcpGateway: registry })
    const publicApp = buildApp({ surface: 'public', internalMcpGateway: registry })

    // Public surface never mounts the internal MCP route.
    const pubRes = await publicApp.handle(
      new Request(`http://127.0.0.1/v1/internal/mcp/${leaseA.leaseId}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer public-test-key', 'content-type': 'application/json' },
        body: JSON.stringify({})
      })
    )
    expect(pubRes.status).toBe(404)

    // OpenAPI document omits internal MCP routes.
    const openApiRes = await internalApp.handle(new Request(`http://127.0.0.1${OPENAPI_PATH}/json`))
    expect(openApiRes.status).toBe(200)
    expect(await openApiRes.text()).not.toContain('/internal/mcp')

    // Unscoped internal key is rejected on internal MCP routes.
    const unscopedRes = await internalApp.handle(
      new Request(`http://127.0.0.1/v1/internal/mcp/${leaseA.leaseId}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${internalKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({})
      })
    )
    expect(unscopedRes.status).toBe(403)

    // Model-scoped token is rejected on internal MCP routes.
    const modelRes = await internalApp.handle(
      new Request(`http://127.0.0.1/v1/internal/mcp/${leaseA.leaseId}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${modelToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'openai/gpt-4o-mini' })
      })
    )
    expect(modelRes.status).toBe(403)

    // Mismatched lease token is rejected.
    const wrongLeaseRes = await internalApp.handle(
      new Request(`http://127.0.0.1/v1/internal/mcp/${leaseA.leaseId}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${mcpTokenB}`, 'content-type': 'application/json' },
        body: JSON.stringify({})
      })
    )
    expect(wrongLeaseRes.status).toBe(403)

    // MCP session token cannot call /v1/messages.
    const crossRouteRes = await internalApp.handle(
      new Request('http://127.0.0.1/v1/messages', {
        method: 'POST',
        headers: { Authorization: `Bearer ${mcpTokenA}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'openai/gpt-4o-mini',
          max_tokens: 1,
          messages: [{ role: 'user', content: 'hi' }]
        })
      })
    )
    expect(crossRouteRes.status).toBe(403)

    // Matching token succeeds for initialize even when feature.api_gateway.enabled is false.
    const initRes = await internalApp.handle(
      new Request(`http://127.0.0.1/v1/internal/mcp/${leaseA.leaseId}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${mcpTokenA}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' }
          }
        })
      })
    )
    expect(initRes.status).toBe(200)
    expect(initRes.headers.get('mcp-session-id')).toBeTruthy()
    expect(leaseB.leaseId).not.toBe(leaseA.leaseId)
  })
})
