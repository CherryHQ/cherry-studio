import { InMemoryTransport, ProtocolError, type ClientCapabilities } from '@modelcontextprotocol/client'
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
    return { connection, store, events }
  }

  it('drives a task through input_required (elicitation, roots, sampling) and validates outputSchema', async () => {
    const { connection } = await connectModernWithTasks((server, tasks) => {
      server.registerTool(
        'interactive_job',
        {
          inputSchema: z.object({ topic: z.string() }),
          outputSchema: z.object({ finalText: z.string() })
        },
        async ({ topic }, ctx) => {
          const { result, handle } = tasks.createTask(ctx, { pollIntervalMs: 1_000, ttlMs: 30_000 })
          void (async () => {
            try {
              const answers = await handle.requestInput(
                {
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
                },
                'Need input'
              )
              handle.complete({
                content: [{ type: 'text', text: JSON.stringify(answers) }],
                structuredContent: { finalText: 'completed-with-input' }
              })
            } catch {
              // Store teardown aborts pending waits cleanly.
            }
          })()
          return result as never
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
        const { result, handle } = tasks.createTask(ctx, { pollIntervalMs: 1_000, ttlMs: 30_000 })
        remoteTaskId = handle.taskId
        return result as never
      })
    })

    const controller = new AbortController()
    const pending = connection.callTool('hang_job', {}, { signal: controller.signal, timeoutMs: 5_000 })
    await new Promise((resolve) => setTimeout(resolve, 100))
    controller.abort(new DOMException('User cancelled', 'AbortError'))

    await expect(pending).rejects.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(store.get(remoteTaskId).status).toBe('cancelled')
  })

  it('allows decoupled callToolOrTask, getTask, fulfillTaskInputRequests, updateTask, and cancelTask', async () => {
    const { connection } = await connectModernWithTasks((server, tasks) => {
      server.registerTool('detached_job', { inputSchema: z.object({}) }, async (_args, ctx) => {
        const { result, handle } = tasks.createTask(ctx, { pollIntervalMs: 1_000, ttlMs: 30_000 })
        void handle
          .requestInput({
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
            handle.complete({ content: [{ type: 'text', text: 'all-set' }] })
          })
          .catch(() => undefined)
        return result as never
      })
    })

    const outcome = await connection.callToolOrTask(
      'detached_job',
      {},
      { signal: AbortSignal.timeout(5_000), timeoutMs: 5_000 }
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
        const { result, handle } = tasks.createTask(ctx, { pollIntervalMs: 1_000, ttlMs: 30_000 })
        setTimeout(() => {
          handle.complete({ content: [{ type: 'text', text: 'gateway-done' }] })
        }, 50)
        return result as never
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
        const { result, handle } = tasks.createTask(ctx, { pollIntervalMs: 50, ttlMs: 30_000 })
        void (async () => {
          try {
            await handle.requestInput({
              confirm: {
                method: 'elicitation/create',
                params: {
                  mode: 'form',
                  message: 'Continue?',
                  requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } }
                }
              }
            })
            handle.complete({ content: [{ type: 'text', text: 'wizard-done' }] })
          } catch {
            // Closed on teardown.
          }
        })()
        return result as never
      })
    })

    const origGetTask = connection.getTask.bind(connection)
    let firstPromptPoll = true
    let cachedStaleInput: Awaited<ReturnType<ClientMcpConnection['getTask']>> | undefined
    vi.spyOn(connection, 'updateTask').mockResolvedValueOnce(undefined)
    const getSpy = vi.spyOn(connection, 'getTask').mockImplementation(async (taskId, opts) => {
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
    const startedAt = Date.now()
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
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900)
  })
})
