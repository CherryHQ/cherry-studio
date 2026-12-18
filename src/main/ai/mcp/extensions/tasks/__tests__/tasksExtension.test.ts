import {
  Client,
  CLIENT_CAPABILITIES_META_KEY,
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode
} from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { MCP_HEADER_MISMATCH_ERROR_CODE } from '../../mcpParamHeaders'
import {
  InMemoryTaskStore,
  MIN_TASK_POLL_INTERVAL_MS,
  normalizePollIntervalMs,
  TASKS_EXTENSION_ID,
  TasksClientExtension,
  TasksServerExtension
} from '../index'

describe('2026-07-28 Tasks extension', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups
        .pop()?.()
        .catch(() => undefined)
    }
  })

  async function setupPair(options?: {
    withClientExtension?: boolean
    withServerExtension?: boolean
    store?: InMemoryTaskStore
    setupExtraTools?: (server: McpServer, serverTasks: TasksServerExtension) => void
  }) {
    const store = options?.store ?? new InMemoryTaskStore()
    const serverTasks = new TasksServerExtension(store)
    const clientTasks = new TasksClientExtension()
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    const createServer = () => {
      const server = new McpServer(
        { name: 'tasks-test-server', version: '1.0.0' },
        options?.withServerExtension === false ? {} : { extensions: [serverTasks] }
      )
      server.registerTool(
        'slow_report',
        {
          description: 'Runs asynchronously via task handle',
          inputSchema: z.object({ mode: z.enum(['complete', 'input', 'fail', 'cancel-wait']) }),
          outputSchema: z.object({ summary: z.string() })
        },
        async ({ mode }, ctx) => {
          const { result, handle } = await serverTasks.createTask(ctx, {
            ttlMs: 30_000,
            pollIntervalMs: 1_000,
            statusMessage: 'Queued'
          })
          void (async () => {
            try {
              if (mode === 'complete') {
                await handle.status('Rendering')
                void handle.complete({
                  content: [{ type: 'text', text: 'Done' }],
                  structuredContent: { summary: 'ok' }
                })
                return
              }
              if (mode === 'input') {
                const answers = await handle.requireInput({
                  confirm: {
                    method: 'elicitation/create',
                    params: {
                      mode: 'form',
                      message: 'Approve export?',
                      requestedSchema: {
                        type: 'object',
                        properties: { approved: { type: 'boolean' } },
                        required: ['approved']
                      }
                    }
                  }
                })
                void handle.complete({
                  content: [{ type: 'text', text: `Approved: ${JSON.stringify(answers)}` }],
                  structuredContent: { summary: 'approved' }
                })
                return
              }
              if (mode === 'fail') {
                void handle.fail({ code: ProtocolErrorCode.InternalError, message: 'Render crashed' })
                return
              }
              await new Promise<void>((resolve) => {
                handle.signal.addEventListener('abort', () => resolve(), { once: true })
              })
            } catch {
              // Cancellation rejects pending input waits cleanly.
            }
          })()
          return result
        }
      )
      options?.setupExtraTools?.(server, serverTasks)
      return server
    }

    const handle = serveStdio(createServer, { transport: serverTransport, legacy: 'reject' })
    const client = new Client(
      { name: 'tasks-test-client', version: '1.0.0' },
      {
        capabilities: { elicitation: { form: {} } },
        versionNegotiation: { mode: { pin: '2026-07-28' } },
        ...(options?.withClientExtension === false ? {} : { extensions: [clientTasks] })
      }
    )
    await client.connect(clientTransport)
    cleanups.push(async () => {
      await client.close()
      await handle.close()
      store.close()
    })
    return { client, clientTasks, serverTasks, store }
  }

  it('normalizes poll intervals with a 1000ms floor', () => {
    expect(normalizePollIntervalMs(undefined)).toBe(2_000)
    expect(normalizePollIntervalMs(0)).toBe(MIN_TASK_POLL_INTERVAL_MS)
    expect(normalizePollIntervalMs(250)).toBe(MIN_TASK_POLL_INTERVAL_MS)
    expect(normalizePollIntervalMs(2_500)).toBe(2_500)
  })

  it('creates a task on tools/call even when tool has outputSchema and completes via tasks/get', async () => {
    const { clientTasks } = await setupPair()
    expect(clientTasks.supported).toBe(true)

    const outcome = await clientTasks.callTool({ name: 'slow_report', arguments: { mode: 'complete' } })
    expect(outcome.kind).toBe('task')
    if (outcome.kind !== 'task') throw new Error('Expected task outcome')

    const detailed = await clientTasks.getTask(outcome.task.taskId)
    expect(detailed.status).toBe('completed')
    if (detailed.status !== 'completed') throw new Error('Expected completed task')
    expect(detailed.result.structuredContent).toEqual({ summary: 'ok' })
  })

  it('resumes only for outstanding input and ignores stale answers', async () => {
    const { clientTasks } = await setupPair()
    const outcome = await clientTasks.callTool({ name: 'slow_report', arguments: { mode: 'input' } })
    expect(outcome.kind).toBe('task')
    if (outcome.kind !== 'task') throw new Error('Expected task outcome')

    const waiting = await clientTasks.getTask(outcome.task.taskId)
    expect(waiting.status).toBe('input_required')
    if (waiting.status !== 'input_required') throw new Error('Expected input_required')
    expect(Object.keys(waiting.inputRequests)).toEqual(['confirm'])

    await clientTasks.updateTask(outcome.task.taskId, { wrong: { action: 'decline' } })
    expect(await clientTasks.getTask(outcome.task.taskId)).toMatchObject({
      status: 'input_required',
      inputRequests: waiting.inputRequests
    })

    await clientTasks.updateTask(outcome.task.taskId, {
      confirm: { action: 'accept', content: { approved: true } }
    })

    const completed = await clientTasks.getTask(outcome.task.taskId)
    expect(completed.status).toBe('completed')

    await clientTasks.updateTask(outcome.task.taskId, { confirm: { action: 'decline' } })
    expect(await clientTasks.getTask(outcome.task.taskId)).toEqual(completed)
  })

  it('cancels a running task via tasks/cancel and aborts the server handle signal', async () => {
    const { clientTasks, store } = await setupPair()
    const outcome = await clientTasks.callTool({ name: 'slow_report', arguments: { mode: 'cancel-wait' } })
    if (outcome.kind !== 'task') throw new Error('Expected task outcome')

    await clientTasks.cancel(outcome.task.taskId)
    const cancelled = await clientTasks.getTask(outcome.task.taskId)
    expect(cancelled.status).toBe('cancelled')
    expect((await store.get(outcome.task.taskId))?.status).toBe('cancelled')
  })

  it('surfaces task failure error via FailedTask', async () => {
    const { clientTasks } = await setupPair()
    const outcome = await clientTasks.callTool({ name: 'slow_report', arguments: { mode: 'fail' } })
    if (outcome.kind !== 'task') throw new Error('Expected task outcome')

    const failed = await clientTasks.getTask(outcome.task.taskId)
    expect(failed.status).toBe('failed')
    if (failed.status !== 'failed') throw new Error('Expected failed task')
    expect(failed.error.message).toBe('Render crashed')
  })

  it('rejects task operations when client did not declare io.modelcontextprotocol/tasks', async () => {
    const { client } = await setupPair({ withClientExtension: false })
    await expect(
      client.request(
        {
          method: 'tools/call',
          params: {
            name: 'slow_report',
            arguments: { mode: 'complete' },
            _meta: { [CLIENT_CAPABILITIES_META_KEY]: {} }
          }
        },
        z.looseObject({})
      )
    ).rejects.toMatchObject({
      code: ProtocolErrorCode.MissingRequiredClientCapability,
      data: { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } }
    })
  })

  it('rejects expired tasks after TTL elapses', async () => {
    const store = new InMemoryTaskStore()
    const result = await store.create({ ttlMs: 10 })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(await store.get(result.taskId)).toBeUndefined()
  })

  it('forwards x-mcp-header Mcp-Param-* headers when forwarding and retries once on -32020 mismatch', async () => {
    const { client, clientTasks } = await setupPair()
    const capturedOptions: Array<Record<string, unknown> | undefined> = []
    const requestSpy = vi
      .spyOn(client, 'request')
      .mockImplementationOnce(async (_req, _schema, opts) => {
        capturedOptions.push(opts)
        throw new ProtocolError(MCP_HEADER_MISMATCH_ERROR_CODE, 'stale header schema')
      })
      .mockImplementationOnce(async (_req, _schema, opts) => {
        capturedOptions.push(opts)
        return { content: [{ type: 'text', text: 'retried-ok' }] }
      })

    const initialDef = {
      name: 'headered_tool',
      inputSchema: {
        type: 'object' as const,
        properties: { tenant: { type: 'string', 'x-mcp-header': 'OldTenant' } }
      }
    }
    const refreshedDef = {
      name: 'headered_tool',
      inputSchema: {
        type: 'object' as const,
        properties: { tenant: { type: 'string', 'x-mcp-header': 'Tenant' } }
      }
    }

    const outcome = await clientTasks.forwardToolCall(
      { name: 'headered_tool', arguments: { tenant: 'acme' } },
      {
        toolDefinition: initialDef,
        refreshToolDefinition: async () => refreshedDef
      }
    )

    expect(outcome).toEqual({ content: [{ type: 'text', text: 'retried-ok' }] })
    expect(requestSpy).toHaveBeenCalledTimes(2)
    expect((capturedOptions[0]?.headers as Record<string, string>)?.['Mcp-Param-OldTenant']).toBe('acme')
    expect((capturedOptions[1]?.headers as Record<string, string>)?.['Mcp-Param-Tenant']).toBe('acme')
  })

  it('does not revive an expired task on late completion or input', async () => {
    const store = new InMemoryTaskStore()
    const { taskId } = await store.create({ ttlMs: 10 })
    const handle = store.handle(taskId)
    await new Promise((resolve) => setTimeout(resolve, 25))
    await handle.complete({ content: [] })
    await expect(handle.requireInput({ confirm: { method: 'roots/list' } })).rejects.toThrow()
    expect(handle.signal.aborted).toBe(true)
    expect(await store.get(taskId)).toBeUndefined()
  })

  it('avoids unhandled rejections when runAsTaskIfSupported work aborts after TTL expiration', async () => {
    let workerSettledResolve!: () => void
    const workerSettled = new Promise<void>((resolve) => {
      workerSettledResolve = resolve
    })
    const { clientTasks } = await setupPair({
      setupExtraTools: (server, serverTasks) => {
        server.registerTool(
          'delayed_abort_task',
          { description: 'Waits past TTL after abort', inputSchema: z.object({}) },
          async (_args, ctx) =>
            serverTasks.runAsTaskIfSupported(ctx, { ttlMs: 25 }, async (taskHandle) => {
              await new Promise<void>((resolve) => {
                taskHandle!.signal.addEventListener('abort', () => resolve(), { once: true })
              })
              await new Promise((resolve) => setTimeout(resolve, 45))
              workerSettledResolve()
              throw new DOMException('Cancelled after TTL', 'AbortError')
            }) as never
        )
      }
    })

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const outcome = await clientTasks.callTool({ name: 'delayed_abort_task', arguments: {} })
      expect(outcome.kind).toBe('task')
      if (outcome.kind !== 'task') throw new Error('Expected task outcome')

      await clientTasks.cancel(outcome.task.taskId)
      await workerSettled
      await new Promise((resolve) => setTimeout(resolve, 15))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('aborts pending input and prevents further requests when the store closes', async () => {
    const store = new InMemoryTaskStore()
    const { taskId } = await store.create({ ttlMs: 30_000 })
    const handle = store.handle(taskId)
    const requests = { confirm: { method: 'roots/list' } } as const
    const pending = handle.requireInput(requests)
    store.close()
    await expect(pending).rejects.toThrow()
    await expect(handle.requireInput(requests)).rejects.toThrow()
    expect(handle.signal.aborted).toBe(true)
    expect(await store.get(taskId)).toBeUndefined()
  })

  it('marks the task as failed when runAsTaskIfSupported work throws synchronously', async () => {
    const { clientTasks } = await setupPair({
      setupExtraTools: (server, serverTasks) => {
        server.registerTool(
          'sync_throw_task',
          { description: 'Throws synchronously', inputSchema: z.object({}) },
          async (_args, ctx) =>
            serverTasks.runAsTaskIfSupported(ctx, { ttlMs: 30_000 }, () => {
              throw new Error('sync boom')
            }) as never
        )
      }
    })

    const outcome = await clientTasks.callTool({ name: 'sync_throw_task', arguments: {} })
    expect(outcome.kind).toBe('task')
    if (outcome.kind !== 'task') throw new Error('Expected task outcome')

    const detailed = await clientTasks.getTask(outcome.task.taskId)
    expect(detailed).toMatchObject({
      status: 'failed',
      error: { code: ProtocolErrorCode.InternalError, message: 'sync boom' }
    })
  })
})
