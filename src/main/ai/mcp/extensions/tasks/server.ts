import { type CallToolResult, ProtocolErrorCode, type ServerContext } from '@modelcontextprotocol/server'
import {
  type CreateTaskOptions as SdkCreateTaskOptions,
  declaresTasksExtension,
  InMemoryTaskStore,
  type TaskHandle,
  TasksExtension
} from '@modelcontextprotocol/server/ext/tasks'

type CreateTaskOptions = SdkCreateTaskOptions & { statusMessage?: string }

export { InMemoryTaskStore }

// Keep creation and snapshot reads bound to the same OAuth principal as SDK 2.6.0.
function resolveTaskPrincipal(ctx: ServerContext): string | undefined {
  const authInfo = ctx.http?.authInfo
  if (authInfo === undefined) return undefined
  const subject = authInfo.extra?.['sub']
  return typeof subject === 'string' || typeof subject === 'number'
    ? JSON.stringify([authInfo.clientId, subject])
    : authInfo.clientId
}

export class TasksServerExtension extends TasksExtension {
  declare readonly store: InMemoryTaskStore

  constructor(store = new InMemoryTaskStore()) {
    super(store, { principal: resolveTaskPrincipal })
  }

  async createTask(ctx: ServerContext, { statusMessage, ...options }: CreateTaskOptions = {}) {
    const result = await this.create(ctx, options)
    const handle = this.store.handle(result.taskId)
    if (statusMessage) {
      await handle.status(statusMessage)
      const principal = resolveTaskPrincipal(ctx)
      const latest = await this.store.get(result.taskId, principal !== undefined ? { principal } : undefined)
      if (latest) {
        result.status = latest.status
        result.lastUpdatedAt = latest.lastUpdatedAt
        if (latest.statusMessage !== undefined) {
          result.statusMessage = latest.statusMessage
        }
      }
    }
    return { result, handle }
  }

  async runAsTaskIfSupported(
    ctx: ServerContext,
    options: CreateTaskOptions,
    work: (handle?: TaskHandle) => Promise<CallToolResult>
  ) {
    if (!declaresTasksExtension(ctx)) return work()
    const { result, handle } = await this.createTask(ctx, options)
    void Promise.resolve()
      .then(() => work(handle))
      .then(
        (output) => handle.complete(output),
        (error) =>
          handle.fail({
            code: ProtocolErrorCode.InternalError,
            message: error instanceof Error ? error.message : String(error)
          })
      )
    return result
  }
}
