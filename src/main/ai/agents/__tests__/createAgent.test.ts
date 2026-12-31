import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

const {
  createAgentDataDirectory,
  ensureAgentDataDirectory,
  removeAgentDataDirectory,
  createAgentWithId,
  getAgent,
  getLifecycleState,
  findReusablePresetProviderId,
  protectLocalAgentEnvironment,
  reconcileAgent
} = vi.hoisted(() => ({
  createAgentDataDirectory: vi.fn(),
  ensureAgentDataDirectory: vi.fn(),
  removeAgentDataDirectory: vi.fn(),
  createAgentWithId: vi.fn(),
  getAgent: vi.fn(),
  getLifecycleState: vi.fn(),
  findReusablePresetProviderId: vi.fn(),
  protectLocalAgentEnvironment: vi.fn((input: unknown) => input),
  reconcileAgent: vi.fn()
}))

vi.mock('@data/services/AgentService', () => ({
  agentService: { createAgentWithId, getAgent, getLifecycleState }
}))
vi.mock('@data/services/AgentProviderService', () => ({
  agentProviderService: { findReusablePresetProviderId }
}))
vi.mock('@main/services/localAgentCredentials', () => ({ protectLocalAgentEnvironment }))
vi.mock('../agentDataDirectory', () => ({
  createAgentDataDirectory,
  ensureAgentDataDirectory,
  removeAgentDataDirectory
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    ChannelManager: { reconcileAgent }
  } as never)
})
vi.mock('uuid', () => ({
  v4: () => '11111111-1111-4111-8111-111111111111',
  v5: Object.assign(() => '22222222-2222-5222-8222-222222222222', {
    URL: '6ba7b811-9dad-11d1-80b4-00c04fd430c8'
  })
}))

const { createAgent } = await import('../createAgent')

describe('createAgent', () => {
  const request = {
    type: 'claude-code' as const,
    name: 'Test',
    model: 'anthropic::claude-sonnet' as const
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(application.getPath).mockReturnValue('/tmp/agents')
    createAgentDataDirectory.mockResolvedValue('/tmp/agents/11111111-1111-4111-8111-111111111111')
    ensureAgentDataDirectory.mockResolvedValue('/tmp/agents/22222222-2222-5222-8222-222222222222')
    removeAgentDataDirectory.mockResolvedValue(undefined)
    createAgentWithId.mockImplementation((id: string, input: object) => ({ id, ...input }))
    getAgent.mockReturnValue(null)
    getLifecycleState.mockReturnValue('missing')
    findReusablePresetProviderId.mockReturnValue(undefined)
    protectLocalAgentEnvironment.mockImplementation((input: unknown) => input)
    reconcileAgent.mockImplementation(() => undefined)
  })

  it('provisions Agent data before committing the database row', async () => {
    await expect(createAgent(request)).resolves.toMatchObject({
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Test'
    })
    expect(createAgentDataDirectory).toHaveBeenCalledWith('/tmp/agents', '11111111-1111-4111-8111-111111111111')
    expect(createAgentWithId).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', request)
    expect(createAgentDataDirectory.mock.invocationCallOrder[0]).toBeLessThan(
      createAgentWithId.mock.invocationCallOrder[0]
    )
  })

  it('removes the provisioned directory when the database write fails', async () => {
    createAgentWithId.mockImplementation(() => {
      throw new Error('database failed')
    })

    await expect(createAgent(request)).rejects.toThrow('database failed')
    expect(removeAgentDataDirectory).toHaveBeenCalledWith('/tmp/agents', '11111111-1111-4111-8111-111111111111')
  })

  it('does not write the database when directory provisioning fails', async () => {
    createAgentDataDirectory.mockRejectedValue(new Error('unsafe path'))

    await expect(createAgent(request)).rejects.toThrow('unsafe path')
    expect(createAgentWithId).not.toHaveBeenCalled()
  })

  describe('with channels', () => {
    const withChannels = {
      ...request,
      channels: [{ type: 'telegram' as const, name: 'Telegram', isActive: true, config: { bot_token: 't' } }]
    }

    it('starts the channels only after the Agent and its channels are committed', async () => {
      await createAgent(withChannels)

      expect(reconcileAgent).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111')
      expect(createAgentWithId.mock.invocationCallOrder[0]).toBeLessThan(reconcileAgent.mock.invocationCallOrder[0])
    })

    it('starts no channel when the database write fails', async () => {
      createAgentWithId.mockImplementation(() => {
        throw new Error('channel rejected')
      })

      await expect(createAgent(withChannels)).rejects.toThrow('channel rejected')
      expect(reconcileAgent).not.toHaveBeenCalled()
    })

    it('keeps the committed Agent when its channels fail to start', async () => {
      reconcileAgent.mockImplementation(() => {
        throw new Error('adapter failed')
      })

      await expect(createAgent(withChannels)).resolves.toMatchObject({ id: '11111111-1111-4111-8111-111111111111' })
      expect(removeAgentDataDirectory).not.toHaveBeenCalled()
    })
  })

  it('creates custom local-runtime agents with a fresh UUID, data directory, and no credential re-encryption', async () => {
    const localRequest = {
      type: 'local' as const,
      name: 'Codex Reviewer',
      model: null,
      instructions: 'Review PRs carefully',
      skillIds: ['skill-1'],
      mcps: ['mcp-1'],
      localRuntime: { providerId: 'provider-codex', presetId: 'codex' as const, enabled: true },
      configuration: { avatar: '🤖', local_profile: true }
    }

    await expect(createAgent(localRequest)).resolves.toMatchObject({
      id: '11111111-1111-4111-8111-111111111111',
      type: 'local',
      name: 'Codex Reviewer'
    })
    expect(createAgentDataDirectory).toHaveBeenCalledWith('/tmp/agents', '11111111-1111-4111-8111-111111111111')
    expect(protectLocalAgentEnvironment).not.toHaveBeenCalled()
    expect(createAgentWithId).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', localRequest)
  })

  it('provisions a base local-runtime agent directory without identity files and reuses surviving preset providerId', async () => {
    findReusablePresetProviderId.mockReturnValue('provider-surviving')
    const baseRequest = {
      type: 'local' as const,
      name: 'Codex',
      model: null,
      localRuntime: { presetId: 'codex' as const, enabled: true }
    }

    await expect(createAgent(baseRequest)).resolves.toMatchObject({
      id: '22222222-2222-5222-8222-222222222222',
      type: 'local',
      localRuntime: { presetId: 'codex', providerId: 'provider-surviving', enabled: true }
    })
    expect(ensureAgentDataDirectory).toHaveBeenCalledWith('/tmp/agents', '22222222-2222-5222-8222-222222222222', {
      createFiles: false
    })
    expect(protectLocalAgentEnvironment).toHaveBeenCalled()
  })
})
