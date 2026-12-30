import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { leaseResource } from '@cherrystudio/agent-runtime'
import { openCursorSession, sendCursorTurn, type Run, type SDKAgent } from '@cherrystudio/agent-runtime-cursor'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'

import { acquireLocalAgentBrowserLease } from '../../../mcp/localAgentBrowserBridge'
import { acquireLocalAgentCapabilityLeases } from '../../../mcp/localAgentCapabilityBridge'
import { localLaunch } from '../../__tests__/fixtures/localLaunch'
import { runtimeDriverRegistry } from '../../registry'
import type { AgentRuntimeEvent, AgentRuntimeUserInput } from '../../types'
import { CursorConnection } from '../CursorConnection'
import { listCursorSkillCommands } from '../cursorSkillCommands'

vi.mock('../../../agentSession/localContext', () => ({
  localContext: () => ({ id: 'local-context', runtimeKind: 'local', localProviderId: 'local-backend' }),
  computeLocalAgentProfileSignature: () => '',
  bindLocalContext: (id: string, nativeThreadId: string) => ({
    id,
    runtimeKind: 'local',
    localProviderId: 'local-backend',
    nativeThreadId
  })
}))

vi.mock(import('@cherrystudio/agent-runtime-cursor'), async (importOriginal) => ({
  ...(await importOriginal()),
  openCursorSession: vi.fn(),
  sendCursorTurn: vi.fn()
}))

vi.mock('../../../mcp/localAgentBrowserBridge', () => ({
  acquireLocalAgentBrowserLease: vi.fn()
}))

vi.mock('../../../mcp/localAgentCapabilityBridge', () => ({
  acquireLocalAgentCapabilityLeases: vi.fn(async () => ({ leases: [], dispose: async () => {} }))
}))

function userInput(id: string, text = 'hello'): AgentRuntimeUserInput {
  return {
    message: {
      id,
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text }] }
    }
  } as unknown as AgentRuntimeUserInput
}

async function createCursorSession(nativeModel?: string, resume?: string, defaultModel?: SDKAgent['model']) {
  vi.mocked(acquireLocalAgentBrowserLease).mockResolvedValue(undefined)
  const agent: SDKAgent = {
    agentId: resume ?? 'cursor-agent-1',
    model: nativeModel ? { id: nativeModel } : undefined,
    close: vi.fn(),
    send: vi.fn()
  } as unknown as SDKAgent
  vi.mocked(openCursorSession).mockResolvedValue({
    agent,
    defaultModel,
    effort: undefined,
    lease: leaseResource('in-process', { ownership: 'owned', resource: agent, close: async () => agent.close() })
  })

  const launch = localLaunch({
    presetId: 'cursor',
    enabled: true,
    args: [],
    env: {},
    nativeModel
  })
  const connection = new CursorConnection('session-cursor', 'agent-cursor', launch.config, launch.target)
  const events: AgentRuntimeEvent[] = []
  const drained = (async () => {
    for await (const event of connection.events) events.push(event)
  })()

  await connection.start('/tmp/cursor-workspace', resume)
  return {
    connection,
    events,
    closeAndDrain: async () => {
      await connection.close()
      await drained
    }
  }
}

describe('CursorConnection', () => {
  const dbh = setupTestDatabase()

  afterEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('sends a workspace Skill descriptor through the ordinary user turn', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'cursor-skill-'))
    onTestFinished(() => rm(workspace, { recursive: true, force: true }))
    const skillDir = join(workspace, '.cursor', 'skills', 'review')
    await mkdir(skillDir, { recursive: true })
    const path = join(skillDir, 'SKILL.md')
    await writeFile(path, '---\nname: review\ndescription: Review changes.\n---\nReview the diff.\n')
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent-cursor', name: 'Cursor', type: 'local', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'Workspace', path: workspace, type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-cursor', agentId: 'agent-cursor', workspaceId: 'workspace', name: 'Chat', orderKey: 'a0' })
      .run()
    const { connection, events, closeAndDrain } = await createCursorSession()
    onTestFinished(closeAndDrain)
    vi.spyOn(runtimeDriverRegistry, 'getAgentSessionDriver').mockReturnValue({
      type: 'local',
      validateSession: () => {},
      connect: async () => connection,
      commands: ({ session }) => ({ listOffline: () => listCursorSkillCommands(session.workspace.path) })
    })
    vi.mocked(sendCursorTurn).mockImplementation(
      async (_agent, { text }, _mode, host) =>
        ({
          status: 'completed',
          wait: async () => {
            if (text.includes(JSON.stringify(path)) && text.endsWith('staged changes'))
              host.append('text', 'Reviewed with the selected Skill')
            return { status: 'completed' }
          }
        }) as unknown as Run
    )

    await connection.send(userInput('skill-message', '/skill:review staged changes'))
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'message.parts',
        changes: expect.arrayContaining([expect.objectContaining({ text: 'Reviewed with the selected Skill' })])
      })
    )
  })

  it('forwards the catalog defaults when the session has no effort control', async () => {
    const model = { id: 'composer-2.5', params: [{ id: 'fast', value: 'false' }] }
    const { connection, closeAndDrain } = await createCursorSession(model.id, undefined, model)
    onTestFinished(closeAndDrain)
    vi.mocked(sendCursorTurn).mockResolvedValueOnce({
      status: 'completed',
      wait: async () => ({ id: 'run-1', status: 'completed', model })
    } as unknown as Run)

    await connection.send(userInput('msg-1'))
    expect(vi.mocked(sendCursorTurn).mock.calls[0][4]).toEqual(model)
  })

  it('reports the last model call as context usage and keeps the turn total for billing', async () => {
    const { connection, events, closeAndDrain } = await createCursorSession('claude-sonnet-4-6')
    const run: Run = {
      status: 'completed',
      wait: async () =>
        ({
          id: 'run-1',
          status: 'completed',
          model: { id: 'claude-sonnet-4-6' },
          usage: {
            inputTokens: 20_000,
            outputTokens: 300,
            totalTokens: 20_300
          }
        }) as unknown as Awaited<ReturnType<Run['wait']>>,
      cancel: vi.fn()
    } as unknown as Run
    vi.mocked(sendCursorTurn).mockImplementation(async (_agent, _prompt, _mode, host) => {
      host.modelCallCompleted('first-call', 8_000)
      host.modelCallCompleted('last-call', 12_000)
      return run
    })

    await connection.send(userInput('msg-1'))
    await closeAndDrain()

    expect(events).toContainEqual({
      type: 'local-turn-usage',
      summary: expect.objectContaining({
        nativeSessionId: 'cursor-agent-1',
        model: 'claude-sonnet-4-6',
        usage: expect.objectContaining({
          inputTokens: 20_000,
          outputTokens: 300,
          totalTokens: 20_300
        })
      })
    })
    expect(events).toContainEqual({
      type: 'context-usage',
      result: {
        status: 'confirmed',
        value: {
          model: 'claude-sonnet-4-6',
          revision: 'last-call',
          basis: 'last-request',
          used: { tokens: 12_000, precision: 'reported' }
        }
      }
    })
  })

  it('keeps reporting aggregate usage without a model-call observation', async () => {
    const { connection, events, closeAndDrain } = await createCursorSession('auto')
    const makeRun = (inputTokens: number): Run =>
      ({
        status: 'completed',
        wait: async () =>
          ({
            id: 'run-1',
            status: 'completed',
            model: { id: 'auto' },
            usage: { inputTokens, outputTokens: 50, totalTokens: inputTokens + 50 }
          }) as unknown as Awaited<ReturnType<Run['wait']>>,
        cancel: vi.fn()
      }) as unknown as Run

    vi.mocked(sendCursorTurn).mockResolvedValueOnce(makeRun(400)).mockResolvedValueOnce(makeRun(800))

    await connection.send(userInput('msg-1'))
    await connection.send(userInput('msg-2'))
    await closeAndDrain()

    const contextEvents = events.filter((event) => event.type === 'context-usage')
    expect(contextEvents).toEqual([
      {
        type: 'context-usage',
        result: {
          status: 'unsupported',
          error: {
            operation: 'contextUsage',
            code: 'unsupported',
            message: 'This agent does not report context usage'
          }
        }
      }
    ])
    expect(events.filter((event) => event.type === 'local-turn-usage')).toHaveLength(2)
  })

  it('emits unsupported context-usage once across multiple turns when usage is omitted', async () => {
    const { connection, events, closeAndDrain } = await createCursorSession('claude-sonnet-4-6')
    const makeRun = (): Run =>
      ({
        status: 'completed',
        wait: async () =>
          ({
            id: 'run-1',
            status: 'completed',
            model: { id: 'claude-sonnet-4-6' }
          }) as unknown as Awaited<ReturnType<Run['wait']>>,
        cancel: vi.fn()
      }) as unknown as Run

    vi.mocked(sendCursorTurn).mockResolvedValueOnce(makeRun()).mockResolvedValueOnce(makeRun())

    await connection.send(userInput('msg-1'))
    await connection.send(userInput('msg-2'))
    await closeAndDrain()

    const contextEvents = events.filter((event) => event.type === 'context-usage')
    expect(contextEvents).toEqual([
      {
        type: 'context-usage',
        result: {
          status: 'unsupported',
          error: {
            operation: 'contextUsage',
            code: 'unsupported',
            message: 'This agent does not report context usage'
          }
        }
      }
    ])
  })

  it('passes session nativeModel to openCursorSession on both initial create and resume', async () => {
    const first = await createCursorSession('claude-sonnet-4-6')
    await first.closeAndDrain()
    const resumed = await createCursorSession('claude-sonnet-4-6', 'cursor-agent-1')
    await resumed.closeAndDrain()

    expect(
      vi.mocked(openCursorSession).mock.calls.map(([arg]) => ({ model: arg.model, agentId: arg.agentId }))
    ).toEqual([
      { model: 'claude-sonnet-4-6', agentId: undefined },
      { model: 'claude-sonnet-4-6', agentId: 'cursor-agent-1' }
    ])
  })

  it('forwards custom MCP leases and prepends fallback instructions only on turn 1 when not resuming', async () => {
    const dispose = vi.fn(async () => {})
    vi.mocked(acquireLocalAgentCapabilityLeases).mockResolvedValue({
      leases: [
        {
          name: 'cherry_skills',
          url: 'http://127.0.0.1:4321/skills',
          token: 'tok-skills',
          headers: { authorization: 'Bearer tok-skills' },
          dispose
        }
      ],
      dispose
    })
    vi.mocked(acquireLocalAgentBrowserLease).mockResolvedValue(undefined)
    const sentTexts: string[] = []
    const agent: SDKAgent = { agentId: 'cursor-custom-1', close: vi.fn(), send: vi.fn() } as unknown as SDKAgent
    vi.mocked(openCursorSession).mockResolvedValue({
      agent,
      effort: undefined,
      lease: leaseResource('in-process', { ownership: 'owned', resource: agent, close: async () => agent.close() })
    })
    vi.mocked(sendCursorTurn).mockImplementation(async (_agent, { text }) => {
      sentTexts.push(text)
      return { status: 'completed', wait: async () => ({ status: 'completed' }) } as unknown as Run
    })

    const launch = localLaunch({ presetId: 'cursor', enabled: true, args: [], env: {} })
    const fresh = new CursorConnection('session-fresh', 'agent-custom', launch.config, launch.target, false, {
      systemPrompt: 'Be concise.'
    })
    await fresh.start('/tmp/cursor-workspace')
    expect(vi.mocked(openCursorSession).mock.lastCall?.[0]).toMatchObject({
      mcpServers: {
        cherry_skills: {
          type: 'http',
          url: 'http://127.0.0.1:4321/skills',
          headers: { authorization: 'Bearer tok-skills' }
        }
      }
    })
    await fresh.send(userInput('t1', 'First turn'))
    await fresh.send(userInput('t2', 'Second turn'))
    await fresh.close()

    expect(sentTexts).toEqual(['<agent_instructions>\nBe concise.\n</agent_instructions>\n\nFirst turn', 'Second turn'])

    sentTexts.length = 0
    const resumed = new CursorConnection('session-resumed', 'agent-custom', launch.config, launch.target, false, {
      systemPrompt: 'Be concise.'
    })
    await resumed.start('/tmp/cursor-workspace', 'cursor-custom-1')
    await resumed.send(userInput('t3', 'Resumed turn'))
    await resumed.close()

    expect(sentTexts).toEqual(['Resumed turn'])
  })

  it('re-injects supersedes-prior instructions and withdrawal blocks on resumed Cursor contexts only after turn completion', async () => {
    const { agentSessionContextService } = await import('@data/services/AgentSessionContextService')
    let persistedHash: string | undefined
    const setHashSpy = vi
      .spyOn(agentSessionContextService, 'setInjectedPromptHash')
      .mockImplementation((_id, nextHash) => {
        persistedHash = nextHash
        return undefined
      })

    vi.mocked(acquireLocalAgentCapabilityLeases).mockResolvedValue({ leases: [], dispose: async () => {} })
    vi.mocked(acquireLocalAgentBrowserLease).mockResolvedValue(undefined)
    const sentTexts: string[] = []
    const agent: SDKAgent = { agentId: 'cursor-custom-2', close: vi.fn(), send: vi.fn() } as unknown as SDKAgent
    vi.mocked(openCursorSession).mockResolvedValue({
      agent,
      effort: undefined,
      lease: leaseResource('in-process', { ownership: 'owned', resource: agent, close: async () => agent.close() })
    })

    // First send fails -> injectedPromptHash must NOT be persisted.
    vi.mocked(sendCursorTurn)
      .mockImplementationOnce(async (_agent, { text }) => {
        sentTexts.push(text)
        return {
          status: 'error',
          wait: async () => ({ status: 'error', error: { message: 'network failure' } })
        } as unknown as Run
      })
      .mockImplementation(async (_agent, { text }) => {
        sentTexts.push(text)
        return { status: 'completed', wait: async () => ({ status: 'completed' }) } as unknown as Run
      })

    const baseLaunch = localLaunch({ presetId: 'cursor', enabled: true, args: [], env: {} })
    const makeResumeTarget = (hash?: string) => ({
      ...baseLaunch.target,
      kind: 'resume' as const,
      context: {
        id: 'ctx-cursor-1',
        sessionId: 'session-cursor-1',
        runtimeKind: 'local' as const,
        status: 'active' as const,
        nativeThreadId: 'cursor-custom-2',
        durableStoreId: null,
        localProviderId: baseLaunch.target.providerId,
        runtimeMeta: hash !== undefined ? { injectedPromptHash: hash } : null,
        handoffCutoffMessageId: null,
        handoffStatus: 'none' as const,
        parentContextId: null,
        spawnToolCallId: null,
        projectionState: null,
        createdAt: Date.now(),
        updatedAt: Date.now()
      }
    })

    const failedConn = new CursorConnection(
      'session-cursor-1',
      'agent-custom',
      baseLaunch.config,
      makeResumeTarget(),
      false,
      { systemPrompt: 'Initial prompt.' }
    )
    await failedConn.start('/tmp/cursor-workspace', 'cursor-custom-2')
    await failedConn.send(userInput('t-fail', 'Try 1'))
    expect(persistedHash).toBeUndefined()

    // Retry on same connection succeeds and commits the hash.
    await failedConn.send(userInput('t-ok', 'Try 2'))
    await failedConn.close()
    expect(persistedHash).toBeTruthy()
    const committedHash = persistedHash!

    // Resuming with edited instructions emits supersedes-prior; resuming with cleared instructions withdraws prior block.
    sentTexts.length = 0
    const updatedConn = new CursorConnection(
      'session-cursor-1',
      'agent-custom',
      baseLaunch.config,
      makeResumeTarget(committedHash),
      false,
      { systemPrompt: 'Updated prompt.' }
    )
    await updatedConn.start('/tmp/cursor-workspace', 'cursor-custom-2')
    await updatedConn.send(userInput('t-upd', 'After edit'))
    await updatedConn.close()
    expect(sentTexts[0]).toContain('<agent_instructions update="supersedes-prior">')
    expect(sentTexts[0]).toContain('Updated prompt.')

    sentTexts.length = 0
    const clearedConn = new CursorConnection(
      'session-cursor-1',
      'agent-custom',
      baseLaunch.config,
      makeResumeTarget(persistedHash),
      false,
      {}
    )
    await clearedConn.start('/tmp/cursor-workspace', 'cursor-custom-2')
    await clearedConn.send(userInput('t-clr', 'After clear'))
    await clearedConn.close()
    expect(sentTexts[0]).toContain('<agent_instructions update="supersedes-prior">')
    expect(sentTexts[0]).toContain('cleared')
    expect(persistedHash).toBe('')
    setHashSpy.mockRestore()
  })
})
