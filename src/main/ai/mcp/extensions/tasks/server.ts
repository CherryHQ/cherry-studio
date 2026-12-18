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

export class TasksServerExtension extends TasksExtension {
  declare readonly store: InMemoryTaskStore

  constructor(store = new InMemoryTaskStore()) {
    super(store)
  }

  async createTask(ctx: ServerContext, { statusMessage, ...options }: CreateTaskOptions = {}) {
    const result = await this.create(ctx, options)
    const handle = this.store.handle(result.taskId)
    if (statusMessage) {
      await handle.status(statusMessage)
      result.statusMessage = statusMessage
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
