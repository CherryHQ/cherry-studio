import { createRequire } from 'node:module'

import {
  InMemoryTransport,
  isJSONRPCRequest,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  type ClientCapabilities
} from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { InMemoryTaskStore, TASKS_EXTENSION_ID, TasksServerExtension } from '../../extensions/tasks'
import { ClientMcpConnection } from '../ClientMcpConnection'
import type { McpConnectionEvents } from '../McpConnection'

function createEvents(): McpConnectionEvents {
  return {
    toolsChanged: vi.fn(),
    promptsChanged: vi.fn(),
    resourcesChanged: vi.fn(),
    resourceUpdated: vi.fn(),
    taskUpdated: vi.fn(),
    closed: vi.fn(),
    log: vi.fn()
  }
}

describe('ClientMcpConnection MCP Tasks support', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups
        .pop()?.()
        .catch(() => undefined)
    }
  })

  async function connectModernWithTasks(setupTools: (server: McpServer, tasks: TasksServerExtension) => void) {
    const store = new InMemoryTaskStore()
    const tasks = new TasksServerExtension(store)
    const [upstream, peer] = InMemoryTransport.createLinkedPair()
    const serverHandle = serveStdio(
      () => {
        const server = new McpServer({ name: 'task-server', version: '1.0.0' }, { extensions: [tasks] })
        setupTools(server, tasks)
        return server
      },
      { transport: peer, legacy: 'reject' }
    )
    const events = createEvents()
    const connection = new ClientMcpConnection(
      { name: 'cherry-test', version: '1.0.0' },
      {
        capabilities: { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} },
        versionNegotiation: { mode: { pin: '2026-07-28' } }
      },
      events
    )
    await connection.connect(upstream)
    cleanups.push(async () => {
      await connection.close()
      await serverHandle.close()
      store.close()
    })
    return { connection, store, events, peer }
  }

  it.each([true, false])(
    'gateway refreshes missing headers and relays input_required (resolveTasks=%s)',
    async (resolveTasks) => {
      const { connection, peer } = await connectModernWithTasks((server) => {
        server.registerTool('existing', { inputSchema: z.object({}) }, async () => ({ content: [] }))
      })
      await connection.listTools()
      const original = peer.onmessage
      const requests = vi.spyOn(connection['client'], 'request')
      let calls = 0
      peer.onmessage = (message, extra) => {
        if (!isJSONRPCRequest(message)) return original?.(message, extra)
        const reply = { jsonrpc: '2.0' as const, id: message.id }
        if (message.method === 'tools/list' && calls > 0)
          return peer.send({
            ...reply,
            result: {
              resultType: 'complete',
              ttlMs: 60000,
              cacheScope: 'private',
              tools: [
                {
                  name: 'added',
                  inputSchema: { type: 'object', properties: { tenant: { type: 'string', 'x-mcp-header': 'Tenant' } } },
                  outputSchema: { type: 'object', required: ['ok'] }
                }
              ]
            }
          })
        if (message.method === 'tools/call') {
          calls++
          if (calls === 1) return peer.send({ ...reply, error: { code: -32020, message: 'missing tenant' } })
          if (calls === 2)
            return peer.send({
              ...reply,
              result: {
                resultType: 'input_required',
                requestState: 'round-1',
                inputRequests: {
                  confirm: {
                    method: 'elicitation/create',
                    params: { message: 'Approve?', requestedSchema: { type: 'object', properties: {} } }
                  }
                }
              }
            })
          return peer.send({
            ...reply,
            result: { resultType: 'complete', content: [], structuredContent: { wrong: true } }
          })
        }
        return original?.(message, extra)
      }
      const options = {
        signal: AbortSignal.timeout(3000),
        timeoutMs: 3000,
        capabilities: { elicitation: { form: {} }, ...(!resolveTasks && { extensions: { [TASKS_EXTENSION_ID]: {} } }) }
      }
      const params = { name: 'added', arguments: { tenant: 'acme' } }
      await expect(connection.forwardRequest('tools/call', params, options)).resolves.toMatchObject({
        resultType: 'input_required',
        requestState: 'round-1'
      })
      const attempts = requests.mock.calls.filter(([request]) => request.method === 'tools/call')
      expect(attempts).toHaveLength(2)
      expect(attempts[1].at(-1)).toMatchObject({ headers: { 'Mcp-Param-Tenant': 'acme' } })
      await expect(
        connection.forwardRequest(
          'tools/call',
          { ...params, requestState: 'round-1', inputResponses: { confirm: { action: 'accept' } } },
          options
        )
      ).rejects.toThrow(/output schema/i)
    }
  )

  it('drives a task through input_required (elicitation, roots, sampling) and validates outputSchema', async () => {
    const { connection } = await connectModernWithTasks((server, tasks) => {
      server.registerTool(
        'interactive_job',
        {
          inputSchema: z.object({ topic: z.string() }),
          outputSchema: z.object({ finalText: z.string() })
        },
        async ({ topic }, ctx) => {
          const { result, handle } = await tasks.createTask(ctx, { pollIntervalMs: 1_000, ttlMs: 30_000 })
          void (async () => {
            try {
              const answers = await handle.requireInput({
                elicit: {
                  method: 'elicitation/create',
                  params: {
                    mode: 'form',
                    message: 'Confirm?',
                    requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } }
                  }
                },
                roots: { method: 'roots/list', params: {} },
                sample: {
                  method: 'sampling/createMessage',
                  params: {
                    maxTokens: 16,
                    messages: [{ role: 'user', content: { type: 'text', text: topic } }]
                  }
                }
              })
              void handle.complete({
                content: [{ type: 'text', text: JSON.stringify(answers) }],
                structuredContent: { finalText: 'completed-with-input' }
              })
            } catch {
              // Store teardown aborts pending waits cleanly.
            }
          })()
          return result
        }
      )
    })

    expect(connection.supportsTasks).toBe(true)
    const onTaskStatus = vi.fn()
    const requestElicitation = vi.fn(async () => ({ action: 'accept' as const, content: { ok: true } }))
    const requestRoots = vi.fn(async () => true)
    const sample = vi.fn(async () => ({
      role: 'assistant' as const,
      model: 'mock-model',
      content: { type: 'text' as const, text: 'sampled' }
    }))

    const result = await connection.callTool(
      'interactive_job',
      { topic: 'hello' },
      {
        signal: AbortSignal.timeout(10_000),
        timeoutMs: 5_000,
        onTaskStatus,
        interactionContext: {
          model: 'mock-model',
          roots: [{ uri: 'file:///workspace', name: 'workspace' }],
          requestElicitation,
          requestRoots,
          sample
        }
      }
    )

    expect(result.structuredContent).toEqual({ finalText: 'completed-with-input' })
    expect(onTaskStatus).toHaveBeenCalled()
    expect(requestElicitation).toHaveBeenCalledTimes(1)
    expect(requestRoots).toHaveBeenCalledTimes(1)
    expect(sample).toHaveBeenCalledTimes(1)
  })

  it('cancels the remote task when callTool signal aborts while waiting', async () => {
    let remoteTaskId = ''
    const { connection, store } = await connectModernWithTasks((server, tasks) => {
      server.registerTool('hang_job', { inputSchema: z.object({}) }, async (_args, ctx) => {
        const { result, handle } = await tasks.createTask(ctx, { pollIntervalMs: 1_000, ttlMs: 30_000 })
        remoteTaskId = handle.taskId
        return result
      })
    })

    const controller = new AbortController()
    const pending = connection.callTool('hang_job', {}, { signal: controller.signal, timeoutMs: 5_000 })
    await new Promise((resolve) => setTimeout(resolve, 100))
    controller.abort(new DOMException('User cancelled', 'AbortError'))

    await expect(pending).rejects.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect((await store.get(remoteTaskId))?.status).toBe('cancelled')
    expect(connection['tasksExtension'].releaseTaskOutputCheck(remoteTaskId)).toBe(false)
  })

  it('releases only the task finished by a terminal push without requiring a final read', async () => {
    const { connection, peer, events, store } = await connectModernWithTasks((server, tasks) => {
      server.registerTool(
        'push_job',
        { inputSchema: z.object({}) },
        async (_args, ctx) => (await tasks.createTask(ctx, { ttlMs: 30000 })).result
      )
    })
    const start = async () => {
      const outcome = await connection.callToolOrTask(
        'push_job',
        {},
        { signal: AbortSignal.timeout(5000), timeoutMs: 5000 }
      )
      if (outcome.kind !== 'task') throw new Error('Expected task')
      return outcome.task.taskId
    }
    const finished = await start()
    const active = await start()
    await store.cancel(finished)
    for (const taskId of [active, finished]) {
      await peer.send({ jsonrpc: '2.0', method: 'notifications/tasks', params: await store.get(taskId) })
    }
    await vi.waitFor(() =>
      expect(events.taskUpdated).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: finished, status: 'cancelled' })
      )
    )
    expect(connection['tasksExtension'].releaseTaskOutputCheck(finished)).toBe(false)
    expect(connection['tasksExtension'].releaseTaskOutputCheck(active)).toBe(true)
  })

  it('allows decoupled callToolOrTask, getTask, fulfillTaskInputRequests, updateTask, and cancelTask', async () => {
    const { connection } = await connectModernWithTasks((server, tasks) => {
      server.registerTool('detached_job', { inputSchema: z.object({}) }, async (_args, ctx) => {
        const { result, handle } = await tasks.createTask(ctx, { pollIntervalMs: 1_000, ttlMs: 30_000 })
        void handle
          .requireInput({
            confirm: {
              method: 'elicitation/create',
              params: {
                mode: 'form',
                message: 'Go?',
                requestedSchema: { type: 'object', properties: { go: { type: 'boolean' } } }
              }
            }
          })
          .then(() => {
            void handle.complete({ content: [{ type: 'text', text: 'all-set' }] })
          })
          .catch(() => undefined)
        return result
      })
    })

    const outcome = await connection.callToolOrTask(
      'detached_job',
      {},
      { interactionContext: { requestElicitation: vi.fn() }, signal: AbortSignal.timeout(5_000), timeoutMs: 5_000 }
    )
    expect(outcome.kind).toBe('task')
    if (outcome.kind !== 'task') throw new Error('Expected task')

    const snapshot = await connection.getTask(outcome.task.taskId, {
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000
    })
    expect(snapshot.status).toBe('input_required')
    if (snapshot.status !== 'input_required') throw new Error('Expected input_required')

    const responses = await connection.fulfillTaskInputRequests(snapshot.inputRequests, {
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
      interactionContext: {
        requestElicitation: async () => ({ action: 'accept', content: { go: true } })
      }
    })
    await connection.updateTask(outcome.task.taskId, responses, {
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000
    })
    const completed = await connection.getTask(outcome.task.taskId, {
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000
    })
    expect(completed.status).toBe('completed')
  })

  it('transparently resolves tasks in forwardRequest for task-unaware downstream gateway clients', async () => {
    const { connection } = await connectModernWithTasks((server, tasks) => {
      server.registerTool('gateway_job', { inputSchema: z.object({}) }, async (_args, ctx) => {
        const { result, handle } = await tasks.createTask(ctx, { pollIntervalMs: 1_000, ttlMs: 30_000 })
        setTimeout(() => {
          void handle.complete({ content: [{ type: 'text', text: 'gateway-done' }] })
        }, 50)
        return result
      })
    })

    const downstreamCapabilities: ClientCapabilities = {}
    const forwarded = await connection.forwardRequest(
      'tools/call',
      { name: 'gateway_job', arguments: {} },
      {
        capabilities: downstreamCapabilities,
        signal: AbortSignal.timeout(10_000),
        timeoutMs: 5_000
      }
    )
    expect(forwarded).toMatchObject({ content: [{ type: 'text', text: 'gateway-done' }] })
    expect((forwarded as { resultType?: unknown }).resultType).toBeUndefined()
  })

  it('disables tasks support on legacy 2025-11-25 and non-advertising 2026-07-28 servers', async () => {
    const [legacyUpstream, legacyPeer] = InMemoryTransport.createLinkedPair()
    const legacyHandle = serveStdio(
      () => {
        const server = new McpServer({ name: 'legacy-server', version: '1.0.0' })
        server.registerTool('ping_tool', { inputSchema: z.object({}) }, async () => ({
          content: [{ type: 'text', text: 'pong' }]
        }))
        return server
      },
      { transport: legacyPeer }
    )
    const legacyConn = new ClientMcpConnection(
      { name: 'cherry-test', version: '1.0.0' },
      {
        capabilities: { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} },
        versionNegotiation: { mode: 'legacy' }
      },
      createEvents()
    )
    await legacyConn.connect(legacyUpstream)
    cleanups.push(async () => {
      await legacyConn.close()
      await legacyHandle.close()
    })

    expect(legacyConn.era).toBe('legacy')
    expect(legacyConn.supportsTasks).toBe(false)
    await expect(legacyConn.getTask('t1')).rejects.toThrow()

    const [modernUpstream, modernPeer] = InMemoryTransport.createLinkedPair()
    const modernHandle = serveStdio(() => new McpServer({ name: 'no-tasks-modern', version: '1.0.0' }), {
      transport: modernPeer,
      legacy: 'reject'
    })
    const modernConn = new ClientMcpConnection(
      { name: 'cherry-test', version: '1.0.0' },
      {
        capabilities: { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} },
        versionNegotiation: { mode: { pin: '2026-07-28' } }
      },
      createEvents()
    )
    await modernConn.connect(modernUpstream)
    cleanups.push(async () => {
      await modernConn.close()
      await modernHandle.close()
    })
    expect(modernConn.era).toBe('modern')
    expect(modernConn.supportsTasks).toBe(false)
    expect(modernConn.serverCapabilities?.extensions?.[TASKS_EXTENSION_ID]).toBeUndefined()
    await expect(modernConn.cancelTask('t1')).rejects.toThrow(Error)
    expect(ProtocolError).toBeDefined()
  })

  it('respects polling interval after tasks/update and avoids duplicate elicitation prompts on stale reads', async () => {
    const { connection } = await connectModernWithTasks((server, tasks) => {
      server.registerTool('wizard_job', { inputSchema: z.object({}) }, async (_args, ctx) => {
        const { result, handle } = await tasks.createTask(ctx, { pollIntervalMs: 50, ttlMs: 30_000 })
        void (async () => {
          try {
            await handle.requireInput({
              confirm: {
                method: 'elicitation/create',
                params: {
                  mode: 'form',
                  message: 'Continue?',
                  requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } }
                }
              }
            })
            void handle.complete({ content: [{ type: 'text', text: 'wizard-done' }] })
          } catch {
            // Closed on teardown.
          }
        })()
        return result
      })
    })

    const origGetTask = connection.getTask.bind(connection)
    let firstPromptPoll = true
    let cachedStaleInput: Awaited<ReturnType<ClientMcpConnection['getTask']>> | undefined
    let updatedAt = 0
    let postUpdateGetAt = 0
    vi.spyOn(connection, 'updateTask').mockImplementationOnce(async () => {
      updatedAt = Date.now()
    })
    const getSpy = vi.spyOn(connection, 'getTask').mockImplementation(async (taskId, opts) => {
      if (updatedAt > 0 && postUpdateGetAt === 0) {
        postUpdateGetAt = Date.now()
      }
      const real = await origGetTask(taskId, opts)
      if (real.status === 'input_required' && firstPromptPoll) {
        firstPromptPoll = false
        cachedStaleInput = real
        return real
      }
      if (cachedStaleInput) {
        const stale = cachedStaleInput
        cachedStaleInput = undefined
        return stale
      }
      if (real.status === 'input_required') {
        return {
          ...real,
          status: 'completed',
          result: { content: [{ type: 'text', text: 'wizard-done' }] }
        } as never
      }
      return real
    })

    const elicitSpy = vi.fn(async () => ({ action: 'accept' as const, content: { ok: true } }))
    const res = await connection.callTool(
      'wizard_job',
      {},
      {
        signal: AbortSignal.timeout(10_000),
        timeoutMs: 5_000,
        interactionContext: { requestElicitation: elicitSpy }
      }
    )

    expect(res).toMatchObject({ content: [{ type: 'text', text: 'wizard-done' }] })
    // Elicitation must only be prompted once even when getTask transiently repeats the same input_required payload.
    expect(elicitSpy).toHaveBeenCalledTimes(1)
    expect(getSpy.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(updatedAt).toBeGreaterThan(0)
    expect(postUpdateGetAt - updatedAt).toBeGreaterThanOrEqual(900)
  })

  it('bridges gateway task input_required rounds via InputRequiredResult, avoids repeating keys in overlapping snapshots, and closes superseded task stream subscriptions', async () => {
    const { connection } = await connectModernWithTasks((server, tasks) => {
      server.registerTool('gateway_wizard', { inputSchema: z.object({}) }, async (_args, ctx) => {
        const { result, handle } = await tasks.createTask(ctx, { pollIntervalMs: 50, ttlMs: 30_000 })
        void (async () => {
          try {
            const answers = await handle.requireInput({
              sample: {
                method: 'sampling/createMessage',
                params: { maxTokens: 16, messages: [{ role: 'user', content: { type: 'text', text: 'sample' } }] }
              },
              confirm: {
                method: 'elicitation/create',
                params: {
                  mode: 'form',
                  message: 'Approve gateway step?',
                  requestedSchema: { type: 'object', properties: { approved: { type: 'boolean' } } }
                }
              }
            })
            void handle.complete({ content: [{ type: 'text', text: `gateway:${JSON.stringify(answers)}` }] })
          } catch {
            // Closed on teardown.
          }
        })()
        return result
      })
    })

    // Round 1 without downstream tasks capability returns InputRequiredResult with cherry-task state.
    const round1 = await connection.forwardRequest(
      'tools/call',
      { name: 'gateway_wizard', arguments: {} },
      {
        signal: AbortSignal.timeout(10_000),
        timeoutMs: 5_000,
        capabilities: { elicitation: { form: {} }, sampling: {} }
      }
    )
    expect(round1).toMatchObject({
      resultType: 'input_required',
      inputRequests: {
        confirm: expect.objectContaining({ method: 'elicitation/create' })
      }
    })
    const paused = round1 as { resultType: 'input_required'; requestState: string }
    expect(paused.requestState.startsWith('cherry-task:')).toBe(true)

    // Round 2 submits inputResponses + requestState and receives the completed upstream task result.
    const round2 = await connection.forwardRequest(
      'tools/call',
      {
        name: 'gateway_wizard',
        arguments: {},
        requestState: paused.requestState,
        inputResponses: {
          sample: {
            model: 'test',
            role: 'assistant',
            content: [
              { type: 'text', text: 'first' },
              { type: 'text', text: 'second' }
            ]
          },
          confirm: { action: 'accept', content: { approved: true } }
        }
      },
      {
        signal: AbortSignal.timeout(10_000),
        timeoutMs: 5_000,
        capabilities: { elicitation: { form: {} }, sampling: {} }
      }
    )
    expect(JSON.stringify(round2)).toContain('second')
    expect(round2).toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining('"approved":true') }]
    })

    // #10: overlapping input snapshots {keyA} -> {keyA, keyB} prompt keyA once and keyB once.
    let pollStep = 0
    const origGet = connection.getTask.bind(connection)
    const getSpy = vi.spyOn(connection, 'getTask').mockImplementation(async (taskId, opts) => {
      const base = await origGet(taskId, opts)
      pollStep++
      if (pollStep === 1) {
        return {
          ...base,
          status: 'input_required',
          inputRequests: {
            keyA: {
              method: 'elicitation/create',
              params: { mode: 'form', message: 'Prompt A', requestedSchema: { type: 'object', properties: {} } }
            }
          }
        } as never
      }
      if (pollStep === 2) {
        return {
          ...base,
          status: 'input_required',
          inputRequests: {
            keyA: {
              method: 'elicitation/create',
              params: { mode: 'form', message: 'Prompt A', requestedSchema: { type: 'object', properties: {} } }
            },
            keyB: {
              method: 'elicitation/create',
              params: { mode: 'form', message: 'Prompt B', requestedSchema: { type: 'object', properties: {} } }
            }
          }
        } as never
      }
      return { ...base, status: 'completed', result: { content: [{ type: 'text', text: 'overlap-ok' }] } } as never
    })
    const updateSpy = vi.spyOn(connection, 'updateTask').mockResolvedValue(undefined)
    const promptedMessages: string[] = []
    const overlapRes = await connection.callTool(
      'gateway_wizard',
      {},
      {
        signal: AbortSignal.timeout(10_000),
        timeoutMs: 5_000,
        interactionContext: {
          requestElicitation: async (req) => {
            promptedMessages.push(req.params.message)
            return { action: 'accept', content: {} }
          }
        }
      }
    )
    expect(overlapRes).toMatchObject({ content: [{ type: 'text', text: 'overlap-ok' }] })
    expect(promptedMessages).toEqual(['Prompt A', 'Prompt B'])
    expect(getSpy).toHaveBeenCalled()
    expect(updateSpy).toHaveBeenCalledTimes(2)

    // #14: concurrent subscribeTaskNotifications calls close superseded streams without leaking.
    const internalClient = (
      connection as unknown as {
        client: {
          listen: (filter: unknown, opts?: unknown) => Promise<{ closed: Promise<string>; close: () => Promise<void> }>
        }
      }
    ).client
    let resolveFirstListen!: (sub: { closed: Promise<string>; close: () => Promise<void> }) => void
    const firstClose = vi.fn(async () => undefined)
    const secondClose = vi.fn(async () => undefined)
    const listenSpy = vi
      .spyOn(internalClient, 'listen')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstListen = resolve
          })
      )
      .mockResolvedValueOnce({ closed: new Promise<string>(() => {}), close: secondClose })

    const firstCall = connection.subscribeTaskNotifications(['task-1'])
    const secondCall = connection.subscribeTaskNotifications(['task-1', 'task-2'])
    resolveFirstListen({ closed: Promise.resolve('local'), close: firstClose })
    await Promise.all([firstCall, secondCall])
    expect(listenSpy).toHaveBeenCalledTimes(2)
    expect(firstClose).toHaveBeenCalledTimes(1)
    expect(secondClose).not.toHaveBeenCalled()
  })

  it('binds gateway requestState to opaque caller/tool/expiry/single-use tokens and keeps polling delayed ack snapshots', async () => {
    const { connection } = await connectModernWithTasks((server, tasks) => {
      server.registerTool('gateway_auth_wizard', { inputSchema: z.object({}) }, async (_args, ctx) => {
        const { result, handle } = await tasks.createTask(ctx, { pollIntervalMs: 50, ttlMs: 30_000 })
        void (async () => {
          try {
            const answers = await handle.requireInput({
              confirm: {
                method: 'elicitation/create',
                params: {
                  mode: 'form',
                  message: 'Confirm action?',
                  requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } }
                }
              }
            })
            void handle.complete({ content: [{ type: 'text', text: `ok:${JSON.stringify(answers)}` }] })
          } catch {
            // Closed on teardown.
          }
        })()
        return result
      })

      server.registerTool('other_tool', { inputSchema: z.object({}) }, async () => ({
        content: [{ type: 'text', text: 'other' }]
      }))
    })

    const round1 = (await connection.forwardRequest(
      'tools/call',
      { name: 'gateway_auth_wizard', arguments: {} },
      {
        signal: AbortSignal.timeout(10_000),
        timeoutMs: 5_000,
        capabilities: { elicitation: { form: {} } },
        callerKey: 'caller-alpha'
      }
    )) as { resultType: 'input_required'; requestState: string }
    expect(round1.resultType).toBe('input_required')

    const validContinueArgs = {
      name: 'gateway_auth_wizard',
      arguments: {},
      requestState: round1.requestState,
      inputResponses: { confirm: { action: 'accept', content: { ok: true } } }
    }

    // Tampered token, mismatched callerKey, and mismatched toolName must fail without consuming the valid token.
    await expect(
      connection.forwardRequest(
        'tools/call',
        { ...validContinueArgs, requestState: `${round1.requestState}tampered` },
        {
          signal: AbortSignal.timeout(5_000),
          timeoutMs: 5_000,
          capabilities: { elicitation: { form: {} } },
          callerKey: 'caller-alpha'
        }
      )
    ).rejects.toThrow(/Invalid or expired MCP task continuation state/)

    await expect(
      connection.forwardRequest('tools/call', validContinueArgs, {
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
        capabilities: { elicitation: { form: {} } },
        callerKey: 'caller-beta'
      })
    ).rejects.toThrow(/Invalid or expired MCP task continuation state/)

    await expect(
      connection.forwardRequest(
        'tools/call',
        { ...validContinueArgs, name: 'other_tool' },
        {
          signal: AbortSignal.timeout(5_000),
          timeoutMs: 5_000,
          capabilities: { elicitation: { form: {} } },
          callerKey: 'caller-alpha'
        }
      )
    ).rejects.toThrow(/Invalid or expired MCP task continuation state/)

    // Valid continuation consumes the token once and returns completion.
    const completed = await connection.forwardRequest('tools/call', validContinueArgs, {
      signal: AbortSignal.timeout(10_000),
      timeoutMs: 5_000,
      capabilities: { elicitation: { form: {} } },
      callerKey: 'caller-alpha'
    })
    expect(completed).toMatchObject({ content: [{ type: 'text', text: expect.stringContaining('"ok":true') }] })

    // Replaying a consumed single-use token must fail.
    await expect(
      connection.forwardRequest('tools/call', validContinueArgs, {
        signal: AbortSignal.timeout(5_000),
        timeoutMs: 5_000,
        capabilities: { elicitation: { form: {} } },
        callerKey: 'caller-alpha'
      })
    ).rejects.toThrow(/Invalid or expired MCP task continuation state/)

    // Expired continuation token must also be rejected.
    const pausedToExpire = (await connection.forwardRequest(
      'tools/call',
      { name: 'gateway_auth_wizard', arguments: {} },
      {
        signal: AbortSignal.timeout(10_000),
        timeoutMs: 5_000,
        capabilities: { elicitation: { form: {} } },
        callerKey: 'caller-alpha'
      }
    )) as { resultType: 'input_required'; requestState: string }

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60 * 1_000)
    try {
      await expect(
        connection.forwardRequest(
          'tools/call',
          {
            name: 'gateway_auth_wizard',
            arguments: {},
            requestState: pausedToExpire.requestState,
            inputResponses: { confirm: { action: 'accept', content: { ok: true } } }
          },
          {
            signal: AbortSignal.timeout(5_000),
            timeoutMs: 5_000,
            capabilities: { elicitation: { form: {} } },
            callerKey: 'caller-alpha'
          }
        )
      ).rejects.toThrow(/Invalid or expired MCP task continuation state/)
    } finally {
      nowSpy.mockRestore()
    }

    // #4: Delayed upstream ack returning already-fulfilled input_required keys keeps polling without re-prompting.
    let ackPollCount = 0
    const origGetTask = connection.getTask.bind(connection)
    const getSpy = vi.spyOn(connection, 'getTask').mockImplementation(async (taskId, opts) => {
      const base = await origGetTask(taskId, opts)
      ackPollCount++
      if (ackPollCount <= 2) {
        return {
          ...base,
          status: 'input_required',
          inputRequests: {
            confirm: {
              method: 'elicitation/create',
              params: {
                mode: 'form',
                message: 'Confirm action?',
                requestedSchema: { type: 'object', properties: {} }
              }
            }
          }
        } as never
      }
      return {
        ...base,
        status: 'completed',
        result: { content: [{ type: 'text', text: 'delayed-ack-complete' }] }
      } as never
    })
    const updateSpy = vi.spyOn(connection, 'updateTask').mockResolvedValue(undefined)

    const delayedFirst = (await connection.forwardRequest(
      'tools/call',
      { name: 'gateway_auth_wizard', arguments: {} },
      {
        signal: AbortSignal.timeout(10_000),
        timeoutMs: 5_000,
        capabilities: { elicitation: { form: {} } }
      }
    )) as { resultType: 'input_required'; requestState: string }
    expect(delayedFirst.resultType).toBe('input_required')

    const delayedFinish = await connection.forwardRequest(
      'tools/call',
      {
        name: 'gateway_auth_wizard',
        arguments: {},
        requestState: delayedFirst.requestState,
        inputResponses: { confirm: { action: 'accept', content: {} } }
      },
      {
        signal: AbortSignal.timeout(10_000),
        timeoutMs: 5_000,
        capabilities: { elicitation: { form: {} } }
      }
    )
    expect(delayedFinish).toMatchObject({ content: [{ type: 'text', text: 'delayed-ack-complete' }] })
    expect(updateSpy).toHaveBeenCalledTimes(1)
    expect(getSpy.mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  async function expectRejectsBeforeDeadline(promise: Promise<unknown>, label: string): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const rejection = await Promise.race([
        promise.then(
          () => {
            throw new Error(`${label} unexpectedly resolved`)
          },
          (error: unknown) => error
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} did not abort before 500ms deadline`)), 500)
        })
      ])
      expect(rejection).toBeInstanceOf(Error)
      return rejection
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  it('honors withRequestContext maxTotalTimeoutMs in getTask, updateTask, and cancelTask', async () => {
    const { connection, peer } = await connectModernWithTasks(() => {})
    const heldMethods = new Set(['tasks/get', 'tasks/update', 'tasks/cancel'])
    const originalOnMessage = peer.onmessage
    peer.onmessage = (message, extra) => {
      if (isJSONRPCRequest(message) && heldMethods.has(message.method)) {
        return
      }
      return originalOnMessage?.(message, extra)
    }

    const opts = () => ({
      signal: new AbortController().signal,
      timeoutMs: 30_000,
      maxTotalTimeoutMs: 50
    })

    await expectRejectsBeforeDeadline(connection.getTask('task-1', opts()), 'getTask')
    await expectRejectsBeforeDeadline(
      connection.updateTask('task-1', { confirm: { action: 'accept' } }, opts()),
      'updateTask'
    )
    await expectRejectsBeforeDeadline(connection.cancelTask('task-1', opts()), 'cancelTask')
  })

  it('checks TTL before polling a live server after the initial wait', async () => {
    const { connection } = await connectModernWithTasks((server, tasks) => {
      server.registerTool(
        'expires',
        { inputSchema: z.object({}) },
        async (_args, ctx) => (await tasks.createTask(ctx, { pollIntervalMs: 1_000, ttlMs: 100 })).result
      )
    })
    const get = vi.spyOn(connection, 'getTask')
    await expect(
      connection.callTool('expires', {}, { signal: AbortSignal.timeout(5000), timeoutMs: 5000 })
    ).rejects.toThrow(/exceeded TTL/)
    expect(get).not.toHaveBeenCalled()
  })

  it('reports connection closure when the peer exits during an in-flight task request', async () => {
    const { connection, peer } = await connectModernWithTasks(() => {})
    const original = peer.onmessage
    peer.onmessage = (message, extra) => {
      if (isJSONRPCRequest(message) && message.method === 'tasks/get') return peer.close()
      return original?.(message, extra)
    }
    const error = await expectRejectsBeforeDeadline(connection.getTask('pending'), 'in-flight tasks/get')
    expect(error).toMatchObject({ code: SdkErrorCode.ConnectionClosed })
  })

  it.each(['callTool', 'forwardRequest'])('ends %s polling when the stdio process exits', async (method) => {
    const require = createRequire(import.meta.url)
    const script = `
      const { McpServer } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/server'))})
      const { serveStdio } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/server/stdio'))})
      const { TasksExtension, InMemoryTaskStore } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/server/ext/tasks'))})
      const { createInterface } = require('node:readline')
      createInterface({ input: process.stdin }).on('line', line => {
        const { method } = JSON.parse(line)
        if (method) console.error(method)
      })
      serveStdio(() => {
        const tasks = new TasksExtension(new InMemoryTaskStore())
        const server = new McpServer({ name: 'exiting', version: '1' }, { extensions: [tasks] })
        server.registerTool('job', { inputSchema: {} }, async (_args, ctx) => {
          const result = await tasks.create(ctx, { pollIntervalMs: 12000, ttlMs: 60000 })
          setTimeout(() => process.exit(0), 100)
          return result
        })
        return server
      })
    `
    const transport = new StdioClientTransport({ command: process.execPath, args: ['-e', script], stderr: 'pipe' })
    let requests = ''
    transport.stderr?.on('data', (chunk) => {
      requests += chunk
    })
    const events = createEvents()
    const connection = new ClientMcpConnection(
      { name: 'test', version: '1' },
      {
        capabilities: { elicitation: { form: {} }, sampling: {}, roots: {} },
        versionNegotiation: { mode: { pin: '2026-07-28' } }
      },
      events
    )
    cleanups.push(() => connection.close())
    await connection.connect(transport)
    expect(connection.supportsTasks).toBe(true)
    const received = vi.spyOn(transport, 'onmessage')
    const get = vi.spyOn(connection, 'getTask')
    const cancel = vi.spyOn(connection, 'cancelTask')
    const options = { signal: new AbortController().signal, timeoutMs: 60_000, capabilities: {} }
    const pending =
      method === 'callTool'
        ? connection.callTool('job', {}, options)
        : connection.forwardRequest('tools/call', { name: 'job', arguments: {} }, options)
    const error = await expectRejectsBeforeDeadline(pending, method)
    expect(received).toHaveBeenCalledWith(
      expect.objectContaining({ result: expect.objectContaining({ resultType: 'task', pollIntervalMs: 12_000 }) })
    )
    expect(error).toBeInstanceOf(SdkError)
    expect(error).toMatchObject({ code: SdkErrorCode.ConnectionClosed, message: 'Connection closed' })
    expect(transport.pid).toBeNull()
    expect(requests).toContain('tools/call')
    expect(requests).not.toMatch(/tasks\/(get|cancel)/)
    expect(events.closed).toHaveBeenCalledExactlyOnceWith(error)
    expect(get).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    expect(events.log).not.toHaveBeenCalledWith(
      'warning',
      'subscriptions',
      expect.stringContaining('could not be restored')
    )
  })

  it('aborts callTool task polling immediately on connection.close() without calling cancelTask', async () => {
    let markTaskCreated!: () => void
    const taskCreated = new Promise<void>((resolve) => {
      markTaskCreated = resolve
    })
    const { connection, events } = await connectModernWithTasks((server, tasks) => {
      server.registerTool('slow_poll_job', { inputSchema: z.object({}) }, async (_args, ctx) => {
        const { result } = await tasks.createTask(ctx, { pollIntervalMs: 30_000, ttlMs: 60_000 })
        markTaskCreated()
        return result
      })
    })

    const cancelSpy = vi.spyOn(connection, 'cancelTask')
    const pending = connection.callTool(
      'slow_poll_job',
      {},
      { signal: new AbortController().signal, timeoutMs: 60_000 }
    )
    await taskCreated
    await new Promise((resolve) => setTimeout(resolve, 50))
    const started = performance.now()
    await connection.close()

    await expectRejectsBeforeDeadline(pending, 'callTool polling')
    expect(performance.now() - started).toBeLessThan(500)
    expect(events.closed).not.toHaveBeenCalled()
    expect(cancelSpy).not.toHaveBeenCalled()
  })

  it('does not send cancelTask when forwardRequest task polling aborts due to connection.close()', async () => {
    let markTaskCreated!: () => void
    const taskCreated = new Promise<void>((resolve) => {
      markTaskCreated = resolve
    })
    const { connection, events } = await connectModernWithTasks((server, tasks) => {
      server.registerTool('gateway_slow_poll', { inputSchema: z.object({}) }, async (_args, ctx) => {
        const { result } = await tasks.createTask(ctx, { pollIntervalMs: 30_000, ttlMs: 60_000 })
        markTaskCreated()
        return result
      })
    })

    const cancelSpy = vi.spyOn(connection, 'cancelTask')
    const pending = connection.forwardRequest(
      'tools/call',
      { name: 'gateway_slow_poll', arguments: {} },
      { capabilities: {}, signal: new AbortController().signal, timeoutMs: 60_000 }
    )
    await taskCreated
    await new Promise((resolve) => setTimeout(resolve, 50))
    const started = performance.now()
    await connection.close()

    await expectRejectsBeforeDeadline(pending, 'forwardRequest polling')
    expect(performance.now() - started).toBeLessThan(500)
    expect(events.closed).not.toHaveBeenCalled()
    expect(cancelSpy).not.toHaveBeenCalled()
  })
})
