import {
  Client,
  CLIENT_CAPABILITIES_META_KEY,
  InMemoryTransport,
  ProtocolErrorCode
} from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'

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

  function createSteppingStore() {
    let now = 0
    return new InMemoryTaskStore({ now: () => (now += 1_000) })
  }

  it.each(['Rendering report', undefined])('matches the stored task for initial message %s', async (statusMessage) => {
    const { clientTasks, store } = await setupPair({
      store: createSteppingStore(),
      setupExtraTools: (server, serverTasks) => {
        server.registerTool('report', { inputSchema: z.object({}) }, async (_args, ctx) =>
          serverTasks.runAsTaskIfSupported(
            ctx,
            { ttlMs: 30_000, pollIntervalMs: 1_000, statusMessage },
            async (handle) => {
              await new Promise<void>((resolve) => handle!.signal.addEventListener('abort', () => resolve()))
              return { content: [] }
            }
          )
        )
      }
    })

    const outcome = await clientTasks.callTool({ name: 'report', arguments: {} })
    if (outcome.kind !== 'task') throw new Error('Expected task outcome')
    const { task } = outcome
    const detailed = await clientTasks.getTask(task.taskId)
    const stored = await store.get(task.taskId)
    expect(task).toMatchObject({
      resultType: 'task',
      taskId: detailed.taskId,
      status: 'working',
      createdAt: detailed.createdAt,
      ttlMs: 30_000,
      pollIntervalMs: 1_000
    })
    expect(task.statusMessage).toBe(statusMessage)
    expect(task.statusMessage).toBe(detailed.statusMessage)
    expect(task.lastUpdatedAt).toBe(detailed.lastUpdatedAt)
    expect(task.lastUpdatedAt).toBe(stored?.lastUpdatedAt)
    if (statusMessage === undefined) {
      expect(task).not.toHaveProperty('statusMessage')
      expect(task.lastUpdatedAt).toBe(task.createdAt)
    } else {
      expect(task.lastUpdatedAt).not.toBe(task.createdAt)
    }
  })

  it('returns the updated receipt for a task bound to an OAuth subject', async () => {
    const { clientTasks, store } = await setupPair({
      store: createSteppingStore(),
      setupExtraTools: (server, serverTasks) => {
        server.registerTool('private_report', { inputSchema: z.object({}) }, async (_args, ctx) => {
          const authInfo = { token: 't', clientId: 'c1', scopes: [], extra: { sub: 'u1' } }
          const { result } = await serverTasks.createTask(
            { ...ctx, http: { authInfo } },
            { statusMessage: 'Rendering report' }
          )
          return result
        })
      }
    })
    const outcome = await clientTasks.callTool({ name: 'private_report', arguments: {} })
    if (outcome.kind !== 'task') throw new Error('Expected task outcome')
    const { task: result } = outcome
    expect(await store.get(result.taskId)).toBeUndefined()
    const stored = await store.get(result.taskId, { principal: JSON.stringify(['c1', 'u1']) })
    expect(result.lastUpdatedAt).toBe(stored?.lastUpdatedAt)
    expect(result.lastUpdatedAt).not.toBe(result.createdAt)
    expect(result.statusMessage).toBe('Rendering report')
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

  it('releases the validator even when a completed task fails its output schema', async () => {
    const { clientTasks } = await setupPair()
    const outcome = await clientTasks.callTool(
      { name: 'slow_report', arguments: { mode: 'complete' } },
      {
        toolDefinition: {
          name: 'slow_report',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object', required: ['missing'] }
        }
      }
    )
    if (outcome.kind !== 'task') throw new Error('Expected task')
    await expect(clientTasks.getTask(outcome.task.taskId)).rejects.toThrow(/output schema/i)
    expect(clientTasks.releaseTaskOutputCheck(outcome.task.taskId)).toBe(false)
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

  it('clears working statusMessage on completed and cancelled tasks while preserving failed error statusMessage', async () => {
    const { clientTasks, store } = await setupPair({
      setupExtraTools: (server, serverTasks) => {
        server.registerTool(
          'status_lifecycle',
          { inputSchema: z.object({ mode: z.enum(['complete', 'cancel', 'fail']) }) },
          async ({ mode }, ctx) =>
            serverTasks.runAsTaskIfSupported(
              ctx,
              { ttlMs: 30_000, pollIntervalMs: 1_000, statusMessage: 'Generating image...' },
              async (taskHandle) => {
                if (mode === 'fail') {
                  throw new Error('Render failed')
                }
                await new Promise<void>((resolve) => {
                  if (mode === 'complete') {
                    setTimeout(resolve, 15)
                  } else {
                    taskHandle!.signal.addEventListener('abort', () => resolve(), { once: true })
                  }
                })
                return { content: [{ type: 'text', text: 'ok' }] }
              }
            ) as never
        )
      }
    })

    // Completed task clears working statusMessage.
    const completeOutcome = await clientTasks.callTool({ name: 'status_lifecycle', arguments: { mode: 'complete' } })
    if (completeOutcome.kind !== 'task') throw new Error('Expected task outcome')
    expect(completeOutcome.task.statusMessage).toBe('Generating image...')
    expect((await store.get(completeOutcome.task.taskId))?.statusMessage).toBe('Generating image...')

    let completed = await clientTasks.getTask(completeOutcome.task.taskId)
    for (let i = 0; i < 20 && completed.status === 'working'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 15))
      completed = await clientTasks.getTask(completeOutcome.task.taskId)
    }
    expect(completed.status).toBe('completed')
    expect(completed.statusMessage).toBeUndefined()
    expect(completed).not.toHaveProperty('statusMessage')
    const storedCompleted = await store.get(completeOutcome.task.taskId)
    expect(storedCompleted?.status).toBe('completed')
    expect(storedCompleted).not.toHaveProperty('statusMessage')

    // Cancelled task clears working statusMessage.
    const cancelOutcome = await clientTasks.callTool({ name: 'status_lifecycle', arguments: { mode: 'cancel' } })
    if (cancelOutcome.kind !== 'task') throw new Error('Expected task outcome')
    expect(cancelOutcome.task.statusMessage).toBe('Generating image...')
    await clientTasks.cancel(cancelOutcome.task.taskId)
    const cancelled = await clientTasks.getTask(cancelOutcome.task.taskId)
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.statusMessage).toBeUndefined()
    expect(cancelled).not.toHaveProperty('statusMessage')
    const storedCancelled = await store.get(cancelOutcome.task.taskId)
    expect(storedCancelled?.status).toBe('cancelled')
    expect(storedCancelled).not.toHaveProperty('statusMessage')

    // Failed task preserves the failure message.
    const failOutcome = await clientTasks.callTool({ name: 'status_lifecycle', arguments: { mode: 'fail' } })
    if (failOutcome.kind !== 'task') throw new Error('Expected task outcome')
    let failed = await clientTasks.getTask(failOutcome.task.taskId)
    for (let i = 0; i < 20 && failed.status === 'working'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 15))
      failed = await clientTasks.getTask(failOutcome.task.taskId)
    }
    expect(failed.status).toBe('failed')
    expect(failed.statusMessage).toBe('Render failed')
    expect((await store.get(failOutcome.task.taskId))?.statusMessage).toBe('Render failed')
  })
})
