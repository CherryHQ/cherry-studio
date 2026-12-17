import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

const {
  createAgentDataDirectoryWithSeedResult,
  removeAgentDataDirectory,
  createAgentWithId,
  listAgents,
  resolveSharedUserProfile,
  reconcileAgent
} = vi.hoisted(() => ({
  createAgentDataDirectoryWithSeedResult: vi.fn(),
  removeAgentDataDirectory: vi.fn(),
  createAgentWithId: vi.fn(),
  listAgents: vi.fn(),
  resolveSharedUserProfile: vi.fn(),
  reconcileAgent: vi.fn()
}))

vi.mock('@data/services/AgentService', () => ({ agentService: { createAgentWithId, listAgents } }))
vi.mock('../agentDataDirectory', () => ({ createAgentDataDirectoryWithSeedResult, removeAgentDataDirectory }))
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
  const agentDataDirectoryResult = {
    agentDataPath: '/tmp/agents/11111111-1111-4111-8111-111111111111',
    userProfileSeeded: false
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(application.getPath).mockReturnValue('/tmp/agents')
    createAgentDataDirectoryWithSeedResult.mockResolvedValue(agentDataDirectoryResult)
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
    expect(createAgentDataDirectoryWithSeedResult).toHaveBeenCalledWith(
      '/tmp/agents',
      '11111111-1111-4111-8111-111111111111',
      undefined
    )
    expect(createAgentWithId).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', request)
    expect(createAgentDataDirectoryWithSeedResult.mock.invocationCallOrder[0]).toBeLessThan(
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
    createAgentDataDirectoryWithSeedResult.mockRejectedValue(new Error('unsafe path'))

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
      createAgentDataDirectoryWithSeedResult.mockResolvedValue({ ...agentDataDirectoryResult, userProfileSeeded: true })
      resolveSharedUserProfile.mockResolvedValue(profile)

      await createAgent(request, inherit)

      // Only active, non-built-in Agents are eligible sources: the trashed /
      // deleted directories a deleted Agent leaves behind are never copied.
      expect(resolveSharedUserProfile).toHaveBeenCalledWith('/tmp/agents', {
        excludeAgentIds: ['11111111-1111-4111-8111-111111111111'],
        eligibleAgentIds: ['source-agent']
      })
      expect(createAgentDataDirectoryWithSeedResult).toHaveBeenCalledWith(
        '/tmp/agents',
        '11111111-1111-4111-8111-111111111111',
        {
          userProfileContent: profile.content
        }
      )
      expect(createAgentWithId).toHaveBeenCalledWith(
        '11111111-1111-4111-8111-111111111111',
        expect.objectContaining({
          configuration: { shared_user_profile_source_agent_id: 'source-agent' }
        })
      )
    })

    it('does not inherit by default, so model-tool creation copies no profile', async () => {
      resolveSharedUserProfile.mockResolvedValue(profile)

      await createAgent(request)
      await createAgent(request, { inheritSharedUserProfile: false })

      expect(resolveSharedUserProfile).not.toHaveBeenCalled()
      expect(createAgentWithId).toHaveBeenCalledTimes(2)
      expect(createAgentWithId).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', request)
    })

    it('does not record the source when the seed write fails', async () => {
      // `userProfileSeeded: false` mirrors a failed USER.md write: creation
      // still succeeds unseeded, but provenance must not be claimed, or a
      // later local profile would activate write-back to that source.
      createAgentDataDirectoryWithSeedResult.mockResolvedValue({
        ...agentDataDirectoryResult,
        userProfileSeeded: false
      })
      resolveSharedUserProfile.mockResolvedValue(profile)

      await expect(createAgent(request, inherit)).resolves.toMatchObject({ name: 'Test' })

      expect(createAgentWithId).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', request)
    })

    it('discards a caller-supplied source when no profile was seeded', async () => {
      // Provenance comes only from main's own seed result: a create command
      // naming a source must not persist it when nothing was seeded.
      const forged = { ...request, configuration: { shared_user_profile_source_agent_id: 'unrelated-agent' } }

      await expect(createAgent(forged, inherit)).resolves.toMatchObject({ name: 'Test' })

      const input = createAgentWithId.mock.calls[0][1] as {
        configuration?: { shared_user_profile_source_agent_id?: string }
      }
      expect(input.configuration?.shared_user_profile_source_agent_id).toBeUndefined()
    })

    it('creates unseeded without the source key when no sibling profile qualifies', async () => {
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

    it('never seeds an inherited profile into an agent created with channels', async () => {
      resolveSharedUserProfile.mockResolvedValue({
        agentId: 'source-agent',
        userPath: '/tmp/agents/source-agent/USER.md',
        content: 'Name: Vincent\nTimezone: UTC+8\nLanguage: English\nUses agents for coding.',
        mtimeMs: 1
      })

      await createAgent(withChannels, inherit)

      // A channel-linked first conversation must never be instructed to
      // summarize a copied personal profile to external participants.
      expect(resolveSharedUserProfile).not.toHaveBeenCalled()
      expect(createAgentDataDirectoryWithSeedResult).toHaveBeenCalledWith(
        '/tmp/agents',
        '11111111-1111-4111-8111-111111111111',
        undefined
      )
      expect(createAgentWithId).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', withChannels)
    })
  })
})
