import { randomUUID } from 'node:crypto'

import {
  CLIENT_CAPABILITIES_META_KEY,
  type ClientCapabilities,
  ProtocolError,
  ProtocolErrorCode,
  type ServerContext,
  type ServerExtension,
  type ServerExtensionContext
} from '@modelcontextprotocol/server'

import {
  CancelTaskParamsSchema,
  clientSupportsTasks,
  type CreateTaskResult,
  type DetailedTask,
  GetTaskParamsSchema,
  isTerminalTaskStatus,
  type JsonRpcErrorObject,
  TASK_CANCEL_METHOD,
  TASK_GET_METHOD,
  TASK_UPDATE_METHOD,
  TASKS_EXTENSION_ID,
  type TaskStatus,
  UpdateTaskParamsSchema
} from './schemas'

export interface CreateTaskOptions {
  ttlMs?: number | null
  pollIntervalMs?: number
  statusMessage?: string
}

export interface ServerTaskHandle {
  readonly taskId: string
  readonly signal: AbortSignal
  updateProgress(statusMessage: string, pollIntervalMs?: number): void
  requestInput(inputRequests: Record<string, unknown>, statusMessage?: string): Promise<Record<string, unknown>>
  complete(result: Record<string, unknown>, statusMessage?: string): void
  fail(error: JsonRpcErrorObject, statusMessage?: string): void
  cancel(statusMessage?: string): void
}

interface StoredTaskRecord {
  taskId: string
  status: TaskStatus
  statusMessage?: string
  createdAt: string
  createdAtMs: number
  lastUpdatedAt: string
  ttlMs: number | null
  pollIntervalMs?: number
  inputRequests?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: JsonRpcErrorObject
  controller: AbortController
  pendingInput?: {
    keys: Set<string>
    resolve: (responses: Record<string, unknown>) => void
    reject: (error: Error) => void
  }
}

function toDetailedTask(record: StoredTaskRecord): DetailedTask {
  const base = {
    taskId: record.taskId,
    createdAt: record.createdAt,
    lastUpdatedAt: record.lastUpdatedAt,
    ttlMs: record.ttlMs,
    ...(record.statusMessage !== undefined ? { statusMessage: record.statusMessage } : {}),
    ...(record.pollIntervalMs !== undefined ? { pollIntervalMs: record.pollIntervalMs } : {})
  }
  switch (record.status) {
    case 'working':
      return { ...base, status: 'working' }
    case 'input_required':
      return { ...base, status: 'input_required', inputRequests: { ...record.inputRequests } }
    case 'completed':
      return { ...base, status: 'completed', result: { ...record.result } }
    case 'failed':
      return {
        ...base,
        status: 'failed',
        error: record.error ?? { code: ProtocolErrorCode.InternalError, message: 'Task failed' }
      }
    case 'cancelled':
      return { ...base, status: 'cancelled' }
  }
}

export class InMemoryTaskStore {
  private readonly records = new Map<string, StoredTaskRecord>()

  private now(): { iso: string; ms: number } {
    const ms = Date.now()
    return { iso: new Date(ms).toISOString(), ms }
  }

  private isExpired(record: StoredTaskRecord, nowMs = Date.now()): boolean {
    return record.ttlMs !== null && nowMs - record.createdAtMs >= record.ttlMs
  }

  private expireRecord(taskId: string, record: StoredTaskRecord): void {
    this.records.delete(taskId)
    const pending = record.pendingInput
    record.pendingInput = undefined
    record.inputRequests = undefined
    pending?.reject(new Error(`Task ${taskId} expired`))
    record.controller.abort(new DOMException(`Task ${taskId} expired`, 'AbortError'))
  }

  public pruneExpired(): number {
    const nowMs = Date.now()
    let pruned = 0
    for (const [taskId, record] of [...this.records.entries()]) {
      if (!this.isExpired(record, nowMs)) continue
      this.expireRecord(taskId, record)
      pruned++
    }
    return pruned
  }

  private requireRecord(taskId: string): StoredTaskRecord {
    const record = this.records.get(taskId)
    if (!record) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown taskId: ${taskId}`)
    }
    if (this.isExpired(record)) {
      this.expireRecord(taskId, record)
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Task expired: ${taskId}`)
    }
    return record
  }

  public create(options: CreateTaskOptions = {}): { result: CreateTaskResult; handle: ServerTaskHandle } {
    this.pruneExpired()
    const { iso, ms } = this.now()
    const taskId = randomUUID()
    const record: StoredTaskRecord = {
      taskId,
      status: 'working',
      ...(options.statusMessage !== undefined ? { statusMessage: options.statusMessage } : {}),
      createdAt: iso,
      createdAtMs: ms,
      lastUpdatedAt: iso,
      ttlMs: options.ttlMs === undefined ? null : options.ttlMs,
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      controller: new AbortController()
    }
    this.records.set(taskId, record)

    const ensureActive = (): boolean => {
      if (this.records.get(taskId) !== record) return false
      if (this.isExpired(record)) {
        this.expireRecord(taskId, record)
        return false
      }
      return true
    }

    const handle: ServerTaskHandle = {
      taskId,
      signal: record.controller.signal,
      updateProgress: (statusMessage, pollIntervalMs) => {
        if (isTerminalTaskStatus(record.status) || !ensureActive()) return
        record.statusMessage = statusMessage
        if (pollIntervalMs !== undefined) record.pollIntervalMs = pollIntervalMs
        record.lastUpdatedAt = this.now().iso
      },
      requestInput: (inputRequests, statusMessage) => {
        if (isTerminalTaskStatus(record.status)) {
          return Promise.reject(new Error(`Cannot request input on terminal task ${taskId} (${record.status})`))
        }
        if (this.records.get(taskId) !== record) {
          return Promise.reject(new DOMException(`Task ${taskId} is no longer active`, 'AbortError'))
        }
        if (this.isExpired(record)) {
          this.expireRecord(taskId, record)
          return Promise.reject(new Error(`Task ${taskId} expired`))
        }
        if (record.pendingInput) {
          return Promise.reject(new Error(`Task ${taskId} already has a pending input request`))
        }
        const keys = new Set(Object.keys(inputRequests))
        if (keys.size === 0) {
          return Promise.reject(new Error(`Task ${taskId} inputRequests must not be empty`))
        }
        record.status = 'input_required'
        record.inputRequests = { ...inputRequests }
        if (statusMessage !== undefined) record.statusMessage = statusMessage
        record.lastUpdatedAt = this.now().iso
        return new Promise<Record<string, unknown>>((resolve, reject) => {
          record.pendingInput = { keys, resolve, reject }
        })
      },
      complete: (result, statusMessage) => {
        if (isTerminalTaskStatus(record.status) || !ensureActive()) return
        const pending = record.pendingInput
        record.pendingInput = undefined
        record.inputRequests = undefined
        record.status = 'completed'
        record.result = { ...result }
        if (statusMessage !== undefined) record.statusMessage = statusMessage
        record.lastUpdatedAt = this.now().iso
        pending?.reject(new Error(`Task ${taskId} completed before input arrived`))
      },
      fail: (error, statusMessage) => {
        if (isTerminalTaskStatus(record.status) || !ensureActive()) return
        const pending = record.pendingInput
        record.pendingInput = undefined
        record.inputRequests = undefined
        record.status = 'failed'
        record.error = { ...error }
        if (statusMessage !== undefined) record.statusMessage = statusMessage
        record.lastUpdatedAt = this.now().iso
        pending?.reject(new Error(error.message))
      },
      cancel: (statusMessage) => {
        if (isTerminalTaskStatus(record.status) || !ensureActive()) return
        this.cancel(taskId, statusMessage)
      }
    }

    const result: CreateTaskResult = {
      resultType: 'task',
      taskId,
      status: record.status,
      ...(record.statusMessage !== undefined ? { statusMessage: record.statusMessage } : {}),
      createdAt: record.createdAt,
      lastUpdatedAt: record.lastUpdatedAt,
      ttlMs: record.ttlMs,
      ...(record.pollIntervalMs !== undefined ? { pollIntervalMs: record.pollIntervalMs } : {})
    }

    return { result, handle }
  }

  public get(taskId: string): DetailedTask {
    return toDetailedTask(this.requireRecord(taskId))
  }

  public update(taskId: string, inputResponses: Record<string, unknown>): void {
    const record = this.requireRecord(taskId)
    if (record.status !== 'input_required' || !record.pendingInput) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Task ${taskId} is not awaiting input (status: ${record.status})`
      )
    }
    const keys = Object.keys(inputResponses)
    if (keys.length === 0) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'inputResponses must not be empty')
    }
    for (const key of keys) {
      if (!record.pendingInput.keys.has(key)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Unexpected inputResponse key "${key}" for task ${taskId}`
        )
      }
    }
    const pending = record.pendingInput
    record.pendingInput = undefined
    record.inputRequests = undefined
    record.status = 'working'
    record.lastUpdatedAt = this.now().iso
    pending.resolve({ ...inputResponses })
  }

  public cancel(taskId: string, statusMessage?: string): void {
    const record = this.requireRecord(taskId)
    if (isTerminalTaskStatus(record.status)) return
    record.status = 'cancelled'
    if (statusMessage !== undefined) record.statusMessage = statusMessage
    record.lastUpdatedAt = this.now().iso
    const pending = record.pendingInput
    record.pendingInput = undefined
    record.inputRequests = undefined
    pending?.reject(new DOMException(statusMessage ?? `Task ${taskId} cancelled`, 'AbortError'))
    record.controller.abort(new DOMException(statusMessage ?? `Task ${taskId} cancelled`, 'AbortError'))
  }

  public close(): void {
    // Snapshot and clear before aborting so re-entrant handle checks see the store closed.
    const entries = [...this.records.entries()]
    this.records.clear()
    for (const [taskId, record] of entries) {
      const pending = record.pendingInput
      record.pendingInput = undefined
      record.inputRequests = undefined
      pending?.reject(new DOMException(`Task store closed (${taskId})`, 'AbortError'))
      record.controller.abort(new DOMException(`Task store closed (${taskId})`, 'AbortError'))
    }
  }
}

export class TasksServerExtension implements ServerExtension {
  public readonly id = TASKS_EXTENSION_ID
  private readonly pendingCreatedTasks = new WeakMap<AbortSignal, CreateTaskResult>()

  constructor(public readonly store: InMemoryTaskStore = new InMemoryTaskStore()) {}

  private assertClientSupportsTasks(ctx: ServerContext): void {
    const clientCapabilities = ctx.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined
    if (!clientSupportsTasks(clientCapabilities)) {
      throw new ProtocolError(
        ProtocolErrorCode.MissingRequiredClientCapability,
        `Client did not declare ${TASKS_EXTENSION_ID}`
      )
    }
  }

  public setup(ctx: ServerExtensionContext): void {
    ctx.capability({})

    ctx.use('tools/call', async (request, serverCtx, next) => {
      try {
        const result = await next(request, serverCtx)
        const created = this.pendingCreatedTasks.get(serverCtx.mcpReq.signal)
        if (!created) return result
        try {
          const latest = this.store.get(created.taskId)
          return {
            ...created,
            status: latest.status,
            lastUpdatedAt: latest.lastUpdatedAt,
            ...(latest.statusMessage !== undefined ? { statusMessage: latest.statusMessage } : {}),
            ...(latest.pollIntervalMs !== undefined ? { pollIntervalMs: latest.pollIntervalMs } : {}),
            ...(latest.ttlMs !== undefined ? { ttlMs: latest.ttlMs } : {})
          }
        } catch {
          return created
        }
      } finally {
        this.pendingCreatedTasks.delete(serverCtx.mcpReq.signal)
      }
    })

    ctx.setRequestHandler(TASK_GET_METHOD, { params: GetTaskParamsSchema }, (params, serverCtx) => {
      this.assertClientSupportsTasks(serverCtx)
      return this.store.get(params.taskId)
    })

    ctx.setRequestHandler(TASK_UPDATE_METHOD, { params: UpdateTaskParamsSchema }, (params, serverCtx) => {
      this.assertClientSupportsTasks(serverCtx)
      if (serverCtx.mcpReq.droppedInputResponseKeys?.length) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Malformed inputResponses entries: ${serverCtx.mcpReq.droppedInputResponseKeys.join(', ')}`
        )
      }
      const inputResponses = serverCtx.mcpReq.inputResponses ?? params.inputResponses
      if (!inputResponses) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Missing inputResponses for tasks/update')
      }
      this.store.update(params.taskId, inputResponses)
      return {}
    })

    ctx.setRequestHandler(TASK_CANCEL_METHOD, { params: CancelTaskParamsSchema }, (params, serverCtx) => {
      this.assertClientSupportsTasks(serverCtx)
      this.store.cancel(params.taskId)
      return {}
    })
  }

  public canCreateTask(ctx: ServerContext): boolean {
    const clientCapabilities = ctx.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined
    return clientSupportsTasks(clientCapabilities)
  }

  public createTask(
    ctx: ServerContext,
    options?: CreateTaskOptions
  ): { result: CreateTaskResult; handle: ServerTaskHandle } {
    this.assertClientSupportsTasks(ctx)
    const created = this.store.create(options)
    this.pendingCreatedTasks.set(ctx.mcpReq.signal, created.result)
    return created
  }

  /**
   * Run work asynchronously as a SEP-2663 task when the client advertises tasks capability,
   * or inline on legacy / task-unaware transports (e.g. 2025 Claude Code bridge).
   */
  public async runAsTaskIfSupported<T extends Record<string, unknown>>(
    ctx: ServerContext,
    options: CreateTaskOptions,
    work: (handle?: ServerTaskHandle) => Promise<T>
  ): Promise<T> {
    if (!this.canCreateTask(ctx)) {
      return work(undefined)
    }
    const { result, handle } = this.createTask(ctx, options)
    // Run inside an async wrapper so synchronous throws fail the task instead of leaving it working.
    const runWork = async () => work(handle)
    void runWork().then(
      (resolved) => handle.complete(resolved),
      (error) => {
        if (handle.signal.aborted) {
          handle.cancel(error instanceof Error ? error.message : 'Task cancelled')
        } else {
          handle.fail({
            code: ProtocolErrorCode.InternalError,
            message: error instanceof Error ? error.message : String(error)
          })
        }
      }
    )
    return result as unknown as T
  }
}
