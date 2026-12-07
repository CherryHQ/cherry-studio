import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  internal: false,
  scope: undefined as { paths: string[]; model: string; cloudGatewayCatalog?: boolean } | undefined
}))

vi.mock('@application', () => ({
  application: {
    get: vi.fn((name: string) =>
      name === 'ApiGatewayService'
        ? {
            isInternalRequest: () => mocks.internal,
            getAgentSessionId: () => undefined,
            getCredentialScope: () => mocks.scope
          }
        : undefined
    )
  }
}))

const { readGatewayRequest } = await import('../gatewayRequest')

const read = () =>
  readGatewayRequest({
    params: { model: 'cherryai-subscription:deepseek-free', messages: [] },
    requestHeaders: new Headers({ 'x-api-key': 'key' })
  })

describe('readGatewayRequest Cherry Cloud gateway catalog', () => {
  beforeEach(() => {
    mocks.internal = false
    mocks.scope = undefined
  })

  it('limits external clients to the gateway catalog', () => {
    expect(read()).toMatchObject({ isInternalRequest: false, cloudGatewayCatalog: true })
  })

  it('limits Code tools whose credential asks for the gateway catalog', () => {
    mocks.internal = true
    mocks.scope = { paths: ['/v1/messages'], model: 'cherryai-subscription:deepseek-free', cloudGatewayCatalog: true }
    expect(read()).toMatchObject({ isInternalRequest: true, cloudGatewayCatalog: true })
  })

  it('leaves other internal callers on every entitled model', () => {
    mocks.internal = true
    expect(read()).toMatchObject({ isInternalRequest: true, cloudGatewayCatalog: false })

    mocks.scope = { paths: ['/v1/chat/completions'], model: 'cherryai-subscription:deepseek-free' }
    expect(read()).toMatchObject({ isInternalRequest: true, cloudGatewayCatalog: false })
  })
})
