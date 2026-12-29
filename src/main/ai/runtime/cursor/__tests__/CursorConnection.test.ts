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
import { acquireLocalAgentSubagentLease } from '../../../mcp/localAgentSubagentBridge'
import { localLaunch } from '../../__tests__/fixtures/localLaunch'
import { runtimeDriverRegistry } from '../../registry'
import type { AgentRuntimeEvent, AgentRuntimeUserInput } from '../../types'
import { CursorConnection } from '../CursorConnection'
import { listCursorSkillCommands } from '../cursorSkillCommands'

vi.mock('../../../agentSession/localContext', () => ({
  localContext: () => ({ id: 'local-context', runtimeKind: 'local', localProviderId: 'local-backend' }),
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

vi.mock(import('../../../mcp/localAgentSubagentBridge'), async (importOriginal) => ({
  ...(await importOriginal()),
  acquireLocalAgentSubagentLease: vi.fn()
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

async function createCursorSession(
  nativeModel?: string,
  resume?: string,
  startOptions?: Parameters<CursorConnection['start']>[2],
  defaultModel?: SDKAgent['model']
) {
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

  await connection.start('/tmp/cursor-workspace', resume, startOptions)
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
    const { connection, closeAndDrain } = await createCursorSession(model.id, undefined, undefined, model)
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

  it('mounts cherry-subagents MCP lease, injects turn-1 fallback subagent prompt only when mounted, and disposes lease on close or concurrent failure', async () => {
    const disposeLease = vi.fn(async () => {})
    vi.mocked(acquireLocalAgentSubagentLease).mockResolvedValueOnce({
      url: 'http://127.0.0.1:19999/mcp',
      token: 'cursor-subagent-token',
      headers: { Authorization: 'Bearer cursor-subagent-token' },
      dispose: disposeLease
    })
    const makeRun = (): Run =>
      ({
        status: 'completed',
        wait: async () => ({ id: 'run-1', status: 'completed' }) as unknown as Awaited<ReturnType<Run['wait']>>,
        cancel: vi.fn()
      }) as unknown as Run
    vi.mocked(sendCursorTurn).mockResolvedValue(makeRun())

    const subagentPrompt = 'SUBAGENT_ROSTER_MARKER'
    const mounted = await createCursorSession('claude-sonnet-4-6', undefined, {
      optionalSystemPrompt: `BASE_PROMPT\n\n${subagentPrompt}`,
      optionalSubagentPrompt: subagentPrompt
    })
    expect(vi.mocked(openCursorSession).mock.calls.at(-1)?.[0]).toMatchObject({
      mcpServers: {
        'cherry-subagents': {
          type: 'http',
          url: 'http://127.0.0.1:19999/mcp'
        }
      }
    })

    await mounted.connection.send(userInput('turn-1', 'first question'))
    await mounted.connection.send(userInput('turn-2', 'second question'))
    expect(vi.mocked(sendCursorTurn).mock.calls[0]?.[1].text).toContain('BASE_PROMPT')
    expect(vi.mocked(sendCursorTurn).mock.calls[0]?.[1].text).toContain(subagentPrompt)
    expect(vi.mocked(sendCursorTurn).mock.calls[0]?.[1].text).toContain('first question')
    expect(vi.mocked(sendCursorTurn).mock.calls[1]?.[1].text).toBe('second question')
    await mounted.closeAndDrain()
    expect(disposeLease).toHaveBeenCalledTimes(1)

    // When subagentLease is undefined, optionalSubagentPrompt is stripped from turn-1 fallback instructions.
    vi.mocked(sendCursorTurn).mockClear()
    vi.mocked(acquireLocalAgentSubagentLease).mockResolvedValueOnce(undefined)
    const unmounted = await createCursorSession('claude-sonnet-4-6', undefined, {
      optionalSystemPrompt: `BASE_PROMPT\n\n${subagentPrompt}`,
      optionalSubagentPrompt: subagentPrompt
    })
    await unmounted.connection.send(userInput('turn-unmounted', 'ask directly'))
    expect(vi.mocked(sendCursorTurn).mock.calls[0]?.[1].text).toContain('BASE_PROMPT')
    expect(vi.mocked(sendCursorTurn).mock.calls[0]?.[1].text).not.toContain(subagentPrompt)
    await unmounted.closeAndDrain()

    // Concurrent browser lease failure disposes an already-acquired subagent lease via connection.close().
    const disposeOnError = vi.fn(async () => {})
    vi.mocked(acquireLocalAgentSubagentLease).mockResolvedValueOnce({
      url: 'http://127.0.0.1:19999/mcp',
      token: 'err-token',
      headers: { Authorization: 'Bearer err-token' },
      dispose: disposeOnError
    })
    vi.mocked(acquireLocalAgentBrowserLease).mockRejectedValueOnce(new Error('cursor browser bridge error'))
    const launch = localLaunch({ presetId: 'cursor', enabled: true, args: [], env: {} })
    const failedConn = new CursorConnection('session-cursor-err', 'agent-cursor', launch.config, launch.target)
    await expect(failedConn.start('/tmp/cursor-workspace')).rejects.toThrow('cursor browser bridge error')
    await failedConn.close()
    expect(disposeOnError).toHaveBeenCalledTimes(1)
  })
})
