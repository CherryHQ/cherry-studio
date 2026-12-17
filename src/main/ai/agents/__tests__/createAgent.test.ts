import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

const {
  createAgentDataDirectory,
  removeAgentDataDirectory,
  createAgentWithId,
  listAgents,
  resolveSharedUserProfile,
  reconcileAgent
} = vi.hoisted(() => ({
  createAgentDataDirectory: vi.fn(),
  removeAgentDataDirectory: vi.fn(),
  createAgentWithId: vi.fn(),
  listAgents: vi.fn(),
  resolveSharedUserProfile: vi.fn(),
  reconcileAgent: vi.fn()
}))

vi.mock('@data/services/AgentService', () => ({ agentService: { createAgentWithId, listAgents } }))
vi.mock('../agentDataDirectory', () => ({ createAgentDataDirectory, removeAgentDataDirectory }))
vi.mock('../sharedUserProfile', () => ({ resolveSharedUserProfile }))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    ChannelManager: { reconcileAgent }
  } as never)
})
vi.mock('uuid', () => ({ v4: () => '11111111-1111-4111-8111-111111111111' }))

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
    listAgents.mockReturnValue({ agents: [], total: 0 })
    resolveSharedUserProfile.mockResolvedValue(undefined)
    removeAgentDataDirectory.mockResolvedValue(undefined)
    createAgentWithId.mockImplementation((id: string, input: object) => ({ id, ...input }))
    reconcileAgent.mockImplementation(() => undefined)
  })

  it('provisions Agent data before committing the database row', async () => {
    await expect(createAgent(request)).resolves.toMatchObject({
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Test'
    })
    expect(createAgentDataDirectory).toHaveBeenCalledWith(
      '/tmp/agents',
      '11111111-1111-4111-8111-111111111111',
      undefined
    )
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

describe('shared user profile inheritance', () => {
    const profile = {
      agentId: 'source-agent',
      userPath: '/tmp/agents/source-agent/USER.md',
      content: 'Name: Vincent\nTimezone: UTC+8\nLanguage: English\nUses agents for coding.',
      mtimeMs: 1
    }

    it('seeds the new agent and records the source when a sibling profile exists', async () => {
      listAgents.mockReturnValue({ agents: [{ id: 'builtin-1' }], total: 1 })
      resolveSharedUserProfile.mockResolvedValue(profile)

      await createAgent(request)

      expect(resolveSharedUserProfile).toHaveBeenCalledWith('/tmp/agents', {
        excludeAgentIds: expect.any(Set)
      })
      const excluded = resolveSharedUserProfile.mock.calls[0][1].excludeAgentIds as Set<string>
      expect(excluded.has('11111111-1111-4111-8111-111111111111')).toBe(true)
      expect(excluded.has('builtin-1')).toBe(true)
      expect(createAgentDataDirectory).toHaveBeenCalledWith('/tmp/agents', '11111111-1111-4111-8111-111111111111', {
        userProfileContent: profile.content
      })
      expect(createAgentWithId).toHaveBeenCalledWith(
        '11111111-1111-4111-8111-111111111111',
        expect.objectContaining({
          configuration: { shared_user_profile_source_agent_id: 'source-agent' }
        })
      )
    })

    it('creates unseeded without the source key when no sibling profile qualifies', async () => {
      resolveSharedUserProfile.mockResolvedValue(undefined)

      await expect(createAgent(request)).resolves.toMatchObject({ name: 'Test' })

      expect(createAgentWithId).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', request)
    })

    it('stays non-fatal when shared-profile resolution fails', async () => {
      resolveSharedUserProfile.mockRejectedValue(new Error('disk gone'))

      await expect(createAgent(request)).resolves.toMatchObject({
        id: '11111111-1111-4111-8111-111111111111'
      })
      expect(createAgentWithId).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', request)
      expect(removeAgentDataDirectory).not.toHaveBeenCalled()
    })

    it('stays non-fatal when listing built-in agents fails', async () => {
      listAgents.mockImplementation(() => {
        throw new Error('database gone')
      })

      await expect(createAgent(request)).resolves.toMatchObject({
        id: '11111111-1111-4111-8111-111111111111'
      })
      expect(resolveSharedUserProfile).not.toHaveBeenCalled()
      expect(createAgentWithId).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', request)
    })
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
})
