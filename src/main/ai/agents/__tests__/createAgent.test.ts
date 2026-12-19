import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

const {
  createAgentDataDirectory,
  removeAgentDataDirectory,
  createAgentWithId,
  listAgents,
  listChannelLinkedAgentIds,
  resolveSharedUserProfile,
  reconcileAgent
} = vi.hoisted(() => ({
  createAgentDataDirectory: vi.fn(),
  removeAgentDataDirectory: vi.fn(),
  createAgentWithId: vi.fn(),
  listAgents: vi.fn(),
  listChannelLinkedAgentIds: vi.fn(),
  resolveSharedUserProfile: vi.fn(),
  reconcileAgent: vi.fn()
}))

vi.mock('@data/services/AgentService', () => ({ agentService: { createAgentWithId, listAgents } }))
vi.mock('@data/services/AgentChannelService', () => ({ agentChannelService: { listChannelLinkedAgentIds } }))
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
  const inherit = { inheritSharedUserProfile: true } as const

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(application.getPath).mockReturnValue('/tmp/agents')
    createAgentDataDirectory.mockResolvedValue('/tmp/agents/11111111-1111-4111-8111-111111111111')
    listChannelLinkedAgentIds.mockReturnValue([])
    listAgents.mockImplementation(({ builtinRole }: { builtinRole?: string } = {}) =>
      builtinRole
        ? { agents: [{ id: 'builtin-1' }], total: 1 }
        : { agents: [{ id: 'source-agent' }, { id: 'builtin-1' }], total: 2 }
    )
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

  describe('shared user profile inheritance', () => {
    const profile = {
      agentId: 'source-agent',
      userPath: '/tmp/agents/source-agent/USER.md',
      content: 'Name: Vincent\nTimezone: UTC+8\nLanguage: English\nUses agents for coding.',
      mtimeMs: 1
    }

    it('records the deferred source when a sibling profile exists, copying no content', async () => {
      resolveSharedUserProfile.mockResolvedValue(profile)

      await createAgent(request, inherit)

      // Only active, non-built-in, non-channel-linked Agents are eligible
      // sources: trashed/deleted directories a deleted Agent leaves behind
      // are never read, and a profile possibly written during external
      // channel onboarding must not propagate.
      expect(resolveSharedUserProfile).toHaveBeenCalledWith('/tmp/agents', {
        excludeAgentIds: ['11111111-1111-4111-8111-111111111111'],
        eligibleAgentIds: ['source-agent']
      })
      // Deferred inheritance: provisioning receives no profile content, so
      // the new Agent's files hold no copied profile at creation.
      expect(createAgentDataDirectory).toHaveBeenCalledWith('/tmp/agents', '11111111-1111-4111-8111-111111111111')
      expect(createAgentWithId).toHaveBeenCalledWith(
        '11111111-1111-4111-8111-111111111111',
        expect.objectContaining({
          configuration: { shared_user_profile_source_agent_id: 'source-agent' }
        })
      )
    })

    it('excludes channel-linked Agents from eligible sources', async () => {
      listChannelLinkedAgentIds.mockReturnValue(['source-agent'])
      resolveSharedUserProfile.mockResolvedValue(profile)

      await createAgent(request, inherit)

      expect(resolveSharedUserProfile).toHaveBeenCalledWith('/tmp/agents', {
        excludeAgentIds: ['11111111-1111-4111-8111-111111111111'],
        eligibleAgentIds: []
      })
    })

    it('does not inherit by default, so model-tool creation copies no profile', async () => {
      resolveSharedUserProfile.mockResolvedValue(profile)

      await createAgent(request)
      await createAgent(request, { inheritSharedUserProfile: false })

      expect(resolveSharedUserProfile).not.toHaveBeenCalled()
      expect(createAgentWithId).toHaveBeenCalledTimes(2)
      expect(createAgentWithId).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', request)
    })

    it('discards a caller-supplied source when no sibling profile qualifies', async () => {
      // Provenance comes only from main's own resolution: a create command
      // naming a source must not persist it when nothing was resolved.
      const forged = { ...request, configuration: { shared_user_profile_source_agent_id: 'unrelated-agent' } }

      await expect(createAgent(forged, inherit)).resolves.toMatchObject({ name: 'Test' })

      const input = createAgentWithId.mock.calls[0][1] as {
        configuration?: { shared_user_profile_source_agent_id?: string }
      }
      expect(input.configuration?.shared_user_profile_source_agent_id).toBeUndefined()
    })

    it('creates without the source key when no sibling profile qualifies', async () => {
      resolveSharedUserProfile.mockResolvedValue(undefined)

      await expect(createAgent(request, inherit)).resolves.toMatchObject({ name: 'Test' })

      expect(createAgentWithId).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', request)
    })

    it('stays non-fatal when shared-profile resolution fails', async () => {
      resolveSharedUserProfile.mockRejectedValue(new Error('disk gone'))

      await expect(createAgent(request, inherit)).resolves.toMatchObject({
        id: '11111111-1111-4111-8111-111111111111'
      })
      expect(createAgentWithId).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', request)
      expect(removeAgentDataDirectory).not.toHaveBeenCalled()
    })

    it('stays non-fatal when listing agents fails', async () => {
      listAgents.mockImplementation(() => {
        throw new Error('database gone')
      })

      await expect(createAgent(request, inherit)).resolves.toMatchObject({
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

    it('never records an inherited profile source for an agent created with channels', async () => {
      resolveSharedUserProfile.mockResolvedValue({
        agentId: 'source-agent',
        userPath: '/tmp/agents/source-agent/USER.md',
        content: 'Name: Vincent\nTimezone: UTC+8\nLanguage: English\nUses agents for coding.',
        mtimeMs: 1
      })

      await createAgent(withChannels, inherit)

      // A channel-linked first conversation must never be instructed to
      // summarize an inherited personal profile to external participants.
      expect(resolveSharedUserProfile).not.toHaveBeenCalled()
      expect(createAgentDataDirectory).toHaveBeenCalledWith('/tmp/agents', '11111111-1111-4111-8111-111111111111')
      expect(createAgentWithId).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', withChannels)
    })
  })
})
