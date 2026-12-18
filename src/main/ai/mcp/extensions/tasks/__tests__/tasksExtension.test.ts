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
          const { result, handle } = serverTasks.createTask(ctx, {
            ttlMs: 30_000,
            pollIntervalMs: 1_000,
            statusMessage: 'Queued'
          })
          void (async () => {
            try {
              if (mode === 'complete') {
                handle.updateProgress('Rendering')
                handle.complete({
                  content: [{ type: 'text', text: 'Done' }],
                  structuredContent: { summary: 'ok' }
                })
                return
              }
              if (mode === 'input') {
                const answers = await handle.requestInput(
                  {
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
                  },
                  'Waiting for approval'
                )
                handle.complete({
                  content: [{ type: 'text', text: `Approved: ${JSON.stringify(answers)}` }],
                  structuredContent: { summary: 'approved' }
                })
                return
              }
              if (mode === 'fail') {
                handle.fail({ code: ProtocolErrorCode.InternalError, message: 'Render crashed' }, 'Failed')
                return
              }
              await new Promise<void>((resolve) => {
                handle.signal.addEventListener('abort', () => resolve(), { once: true })
              })
            } catch {
              // Cancellation rejects pending input waits cleanly.
            }
          })()
          return result as never
        }
      )
      options?.setupExtraTools?.(server, serverTasks)
      return server
    }

    const handle = serveStdio(createServer, { transport: serverTransport, legacy: 'reject' })
    const client = new Client(
      { name: 'tasks-test-client', version: '1.0.0' },
      {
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

    const outcome = await clientTasks.callToolOrTask({ name: 'slow_report', arguments: { mode: 'complete' } })
    expect(outcome.kind).toBe('task')
    if (outcome.kind !== 'task') throw new Error('Expected task outcome')

    const detailed = await clientTasks.getTask(outcome.task.taskId)
    expect(detailed.status).toBe('completed')
    if (detailed.status !== 'completed') throw new Error('Expected completed task')
    expect(detailed.result.structuredContent).toEqual({ summary: 'ok' })
  })

  it('supports input_required resumption and rejects invalid tasks/update keys or states', async () => {
    const { clientTasks } = await setupPair()
    const outcome = await clientTasks.callToolOrTask({ name: 'slow_report', arguments: { mode: 'input' } })
    expect(outcome.kind).toBe('task')
    if (outcome.kind !== 'task') throw new Error('Expected task outcome')

    const waiting = await clientTasks.getTask(outcome.task.taskId)
    expect(waiting.status).toBe('input_required')
    if (waiting.status !== 'input_required') throw new Error('Expected input_required')
    expect(Object.keys(waiting.inputRequests)).toEqual(['confirm'])

    await expect(clientTasks.updateTask(outcome.task.taskId, { wrong: {} })).rejects.toThrow(ProtocolError)

    await clientTasks.updateTask(outcome.task.taskId, {
      confirm: { action: 'accept', content: { approved: true } }
    })

    const completed = await clientTasks.getTask(outcome.task.taskId)
    expect(completed.status).toBe('completed')

    await expect(clientTasks.updateTask(outcome.task.taskId, { confirm: {} })).rejects.toThrow(ProtocolError)
  })

  it('cancels a running task via tasks/cancel and aborts the server handle signal', async () => {
    const { clientTasks, store } = await setupPair()
    const outcome = await clientTasks.callToolOrTask({ name: 'slow_report', arguments: { mode: 'cancel-wait' } })
    if (outcome.kind !== 'task') throw new Error('Expected task outcome')

    await clientTasks.cancelTask(outcome.task.taskId)
    const cancelled = await clientTasks.getTask(outcome.task.taskId)
    expect(cancelled.status).toBe('cancelled')
    expect(store.get(outcome.task.taskId).status).toBe('cancelled')
  })

  it('surfaces task failure error via FailedTask', async () => {
    const { clientTasks } = await setupPair()
    const outcome = await clientTasks.callToolOrTask({ name: 'slow_report', arguments: { mode: 'fail' } })
    if (outcome.kind !== 'task') throw new Error('Expected task outcome')

    const failed = await clientTasks.getTask(outcome.task.taskId)
    expect(failed.status).toBe('failed')
    if (failed.status !== 'failed') throw new Error('Expected failed task')
    expect(failed.error.message).toBe('Render crashed')
  })

  it('rejects task operations when client did not declare io.modelcontextprotocol/tasks', async () => {
    const { client } = await setupPair({ withClientExtension: false })
    const raw = await client.request(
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
    expect(raw).toMatchObject({ isError: true })
    expect(JSON.stringify(raw)).toContain(TASKS_EXTENSION_ID)
  })

  it('rejects expired tasks after TTL elapses', async () => {
    const store = new InMemoryTaskStore()
    const { result } = store.create({ ttlMs: 10 })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(() => store.get(result.taskId)).toThrowError(ProtocolError)
  })

  it('forwards x-mcp-header Mcp-Param-* headers on callToolOrTask and retries once on -32020 mismatch', async () => {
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

    const outcome = await clientTasks.callToolOrTask(
      { name: 'headered_tool', arguments: { tenant: 'acme' } },
      {
        toolDefinition: initialDef,
        refreshToolDefinition: async () => refreshedDef
      }
    )

    expect(outcome).toEqual({ kind: 'complete', result: { content: [{ type: 'text', text: 'retried-ok' }] } })
    expect(requestSpy).toHaveBeenCalledTimes(2)
    expect((capturedOptions[0]?.headers as Record<string, string>)?.['Mcp-Param-OldTenant']).toBe('acme')
    expect((capturedOptions[1]?.headers as Record<string, string>)?.['Mcp-Param-Tenant']).toBe('acme')
  })

  it('ignores late handle.cancel() and handle mutations after TTL expiration', async () => {
    const store = new InMemoryTaskStore()
    const { result, handle } = store.create({ ttlMs: 10 })
    await new Promise((resolve) => setTimeout(resolve, 25))

    expect(() => handle.cancel('late cancel')).not.toThrow()
    expect(() => handle.updateProgress('late progress')).not.toThrow()
    expect(() => handle.complete({ ok: true })).not.toThrow()
    expect(() => handle.fail({ code: ProtocolErrorCode.InternalError, message: 'late fail' })).not.toThrow()
    expect(handle.signal.aborted).toBe(true)
    expect(() => store.get(result.taskId)).toThrowError(ProtocolError)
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
      const outcome = await clientTasks.callToolOrTask({ name: 'delayed_abort_task', arguments: {} })
      expect(outcome.kind).toBe('task')
      if (outcome.kind !== 'task') throw new Error('Expected task outcome')

      await clientTasks.cancelTask(outcome.task.taskId)
      await workerSettled
      await new Promise((resolve) => setTimeout(resolve, 15))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('rejects handle.requestInput() immediately when closed or expired instead of hanging', async () => {
    const raceRequestInput = (taskHandle: ReturnType<InMemoryTaskStore['create']>['handle']) =>
      Promise.race([
        taskHandle.requestInput({ confirm: {} }).then(
          () => 'resolved' as const,
          (error: unknown) => (error instanceof Error ? error.message : String(error))
        ),
        new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 100))
      ])

    const closedStore = new InMemoryTaskStore()
    const { handle: closedHandle } = closedStore.create({ ttlMs: 30_000 })
    closedStore.close()

    const expiredStore = new InMemoryTaskStore()
    const { handle: expiredHandle } = expiredStore.create({ ttlMs: 10 })
    await new Promise((resolve) => setTimeout(resolve, 25))

    const [closedOutcome, expiredOutcome] = await Promise.all([
      raceRequestInput(closedHandle),
      raceRequestInput(expiredHandle)
    ])
    expect(closedOutcome).toMatch(/no longer active/i)
    expect(expiredOutcome).toMatch(/expired/i)
    expect(expiredHandle.signal.aborted).toBe(true)
  })

  it('clears records before aborting tasks on close() and handles re-entrant cancel on expired tasks', async () => {
    const store = new InMemoryTaskStore()
    const taskA = store.create({ ttlMs: 40 })
    const taskB = store.create({ ttlMs: 30_000 })
    let listenerError: unknown
    let taskBVisibleDuringAbort = false
    taskA.handle.signal.addEventListener('abort', () => {
      try {
        store.get(taskB.result.taskId)
        taskBVisibleDuringAbort = true
      } catch {
        taskBVisibleDuringAbort = false
      }
      try {
        taskA.handle.cancel('re-entrant')
      } catch (error) {
        listenerError = error
      }
    })

    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(() => store.close()).not.toThrow()
    expect(listenerError).toBeUndefined()
    expect(taskBVisibleDuringAbort).toBe(false)
    expect(taskA.handle.signal.aborted).toBe(true)
    expect(taskB.handle.signal.aborted).toBe(true)
    expect(() => store.get(taskB.result.taskId)).toThrowError(ProtocolError)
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

    const outcome = await clientTasks.callToolOrTask({ name: 'sync_throw_task', arguments: {} })
    expect(outcome.kind).toBe('task')
    if (outcome.kind !== 'task') throw new Error('Expected task outcome')
    expect(outcome.task.status).toBe('failed')

    const detailed = await clientTasks.getTask(outcome.task.taskId)
    expect(detailed).toMatchObject({
      status: 'failed',
      error: { code: ProtocolErrorCode.InternalError, message: 'sync boom' }
    })
  })
})
