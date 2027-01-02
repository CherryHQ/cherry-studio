import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { LocalAgentModelSelection, LocalAgentRuntime } from '@shared/ai/localAgent'

import type { LocalLaunchTarget } from '../../agentSession/localContext'

const mocks = vi.hoisted(() => ({
  getBinding: vi.fn(),
  getLocalModel: vi.fn<(...args: unknown[]) => LocalAgentModelSelection | undefined>(() => undefined)
}))

vi.mock('@application', () => ({
  application: {
    getExisting: vi.fn(() => undefined)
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

import { LocalConnection } from '../LocalConnection'

class TestLocalConnection extends LocalConnection {
  async send(): Promise<void> {}
  protected async stop(): Promise<void> {}
}

const config: LocalAgentRuntime = {
  runtimeId: 'preset:opencode',
  providerId: 'provider-acp',
  presetId: 'opencode',
  enabled: true,
  args: [],
  env: {}
}

describe('LocalConnection live model target sync', () => {
  beforeEach(() => {
    mocks.getBinding.mockReset().mockReturnValue({
      enabled: true,
      providerId: 'provider-acp',
      presetId: 'opencode',
      args: [],
      env: {},
      encryptedEnv: null
    })
    mocks.getLocalModel.mockReset().mockReturnValue(undefined)
  })

  it('retains the live connection on reconcile after syncing a native session model override', async () => {
    const target: LocalLaunchTarget = {
      kind: 'new',
      providerId: 'provider-acp',
      model: { kind: 'native-default' },
      sessionModelOverride: false,
      env: {},
      encryptedEnv: null
    }
    const connection = new TestLocalConnection('session-1', 'agent-1', config, target)
    expect(await connection.reconcile()).toBe('current')

    // Persist a native override as done by live ACP setSessionModel without syncing target -> would rebuild.
    mocks.getLocalModel.mockReturnValue({ kind: 'native', modelId: 'model-b' })
    expect(await connection.reconcile()).toBe('rebuild')

    // After syncLocalModelTarget updates the connection launch target, reconcile retains the connection.
    connection.syncLocalModelTarget({ kind: 'native', modelId: 'model-b' })
    expect(await connection.reconcile()).toBe('current')
  })
})
