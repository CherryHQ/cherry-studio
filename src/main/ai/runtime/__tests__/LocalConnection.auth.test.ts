import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { LocalAgentRuntime } from '@shared/ai/localAgent'

import type { LocalLaunchTarget } from '../../agentSession/localContext'

const mocks = vi.hoisted(() => ({
  generation: 0,
  recordAuthenticationFailure: vi.fn(),
  clearAuthenticationFailure: vi.fn(),
  getBinding: vi.fn(),
  getLocalModel: vi.fn((..._args: unknown[]) => undefined)
}))

vi.mock('@application', () => ({
  application: {
    getExisting: vi.fn((name: string) =>
      name === 'LocalAgentAuthService'
        ? {
            getAccountGeneration: () => mocks.generation,
            recordAuthenticationFailure: mocks.recordAuthenticationFailure,
            clearAuthenticationFailure: mocks.clearAuthenticationFailure
          }
        : undefined
    )
  }
}))

vi.mock('@data/services/AgentProviderService', () => ({
  agentProviderService: {
    getBinding: (...args: unknown[]) => mocks.getBinding(...args)
  }
}))

vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: {
    getLocalModel: (...args: unknown[]) => mocks.getLocalModel(...args)
  }
}))

vi.mock('../../agentSession/localContext', () => ({
  bindLocalContext: vi.fn(),
  computeLocalAgentProfileSignature: vi.fn(() => ''),
  localBindingMatches: vi.fn(() => true),
  localContext: vi.fn()
}))

import { LocalConnection } from '../LocalConnection'

class TestLocalConnection extends LocalConnection {
  async send(): Promise<void> {}
  protected async stop(): Promise<void> {}

  simulateTurnFinish(error?: unknown, finishReason: 'stop' | 'cancelled' = 'stop') {
    this.active = true
    this.finish(error, finishReason, true)
  }
}

const config: LocalAgentRuntime = {
  providerId: 'provider-codebuddy',
  presetId: 'codebuddy-code',
  enabled: true,
  args: [],
  env: {},
  account: { methodId: 'internal' }
}

const target: LocalLaunchTarget = {
  kind: 'new',
  providerId: 'provider-codebuddy',
  model: { kind: 'native-default' },
  env: {},
  account: { methodId: 'internal' },
  encryptedEnv: null
}

describe('LocalConnection authentication recovery', () => {
  beforeEach(() => {
    mocks.generation = 0
    mocks.recordAuthenticationFailure.mockReset()
    mocks.clearAuthenticationFailure.mockReset()
    mocks.getBinding.mockReset().mockReturnValue({
      enabled: true,
      providerId: 'provider-codebuddy',
      env: {},
      account: { methodId: 'internal' },
      encryptedEnv: null
    })
  })

  it('rebuilds the connection and invalidates auth status after a 401/ACP authentication error', async () => {
    const connection = new TestLocalConnection('session-1', 'agent-1', config, target)
    expect(await connection.reconcile()).toBe('current')

    const authError = Object.assign(
      new Error('Authentication required\n401 Authentication required. Please use /login command'),
      { code: -32000 }
    )
    connection.simulateTurnFinish(authError)

    expect(mocks.recordAuthenticationFailure).toHaveBeenCalledExactlyOnceWith(config)
    expect(await connection.reconcile()).toBe('rebuild')
  })

  it('rebuilds the connection when accountGeneration advances even if localAccount payload is unchanged', async () => {
    const connection = new TestLocalConnection('session-1', 'agent-1', config, target)
    expect(await connection.reconcile()).toBe('current')

    mocks.generation = 1
    expect(await connection.reconcile()).toBe('rebuild')
  })

  it('clears auth invalidation on a successful turn but not on a cancelled turn', async () => {
    const connection = new TestLocalConnection('session-1', 'agent-1', config, target)

    connection.simulateTurnFinish(undefined, 'cancelled')
    expect(mocks.clearAuthenticationFailure).not.toHaveBeenCalled()

    connection.simulateTurnFinish(undefined, 'stop')
    expect(mocks.clearAuthenticationFailure).toHaveBeenCalledExactlyOnceWith(config)
    expect(await connection.reconcile()).toBe('current')
  })
})
