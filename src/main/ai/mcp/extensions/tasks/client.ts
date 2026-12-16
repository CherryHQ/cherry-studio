import {
  type CallToolRequest,
  type Client,
  type ClientExtension,
  type ClientExtensionContext,
  type InputRequiredResult,
  isInputRequiredResult,
  ProtocolError,
  type RequestOptions,
  type Tool,
  withInputRequired
} from '@modelcontextprotocol/client'

import { buildMcpParamHeadersForSchema, MCP_HEADER_MISMATCH_ERROR_CODE } from '../mcpParamHeaders'
import {
  type CallToolOrTaskOutcome,
  CallToolOrTaskWireResultSchema,
  CancelTaskResultSchema,
  type DetailedTask,
  GetTaskResultSchema,
  isCreateTaskResult,
  serverSupportsTasks,
  TASK_CANCEL_METHOD,
  TASK_GET_METHOD,
  TASK_UPDATE_METHOD,
  TASKS_EXTENSION_ID,
  UpdateTaskResultSchema
} from './schemas'

const ForwardableCallToolOrTaskSchema = withInputRequired(CallToolOrTaskWireResultSchema)

export type ForwardCallToolOrTaskOutcome =
  | CallToolOrTaskOutcome
  | { kind: 'input_required'; result: InputRequiredResult }

export class TasksClientExtension implements ClientExtension {
  public readonly id = TASKS_EXTENSION_ID
  private client: Client | undefined

  public setup(ctx: ClientExtensionContext): void {
    this.client = ctx.client
    ctx.capability({})
    ctx.acceptResultType('tools/call', 'task')
  }

  public get supported(): boolean {
    return this.client?.getProtocolEra() === 'modern' && serverSupportsTasks(this.client.getServerCapabilities())
  }

  private requireSupportedClient(): Client {
    if (!this.client) throw new Error('Tasks client extension is not attached to a Client')
    if (!this.supported) throw new Error('Server does not advertise io.modelcontextprotocol/tasks on 2026-07-28')
    return this.client
  }

  public async callToolOrTask(
    params: CallToolRequest['params'],
    options?: RequestOptions & {
      allowInputRequired: true
      toolDefinition?: Tool
      refreshToolDefinition?: () => Promise<Tool | undefined>
    }
  ): Promise<ForwardCallToolOrTaskOutcome>
  public async callToolOrTask(
    params: CallToolRequest['params'],
    options?: RequestOptions & {
      toolDefinition?: Tool
      refreshToolDefinition?: () => Promise<Tool | undefined>
    }
  ): Promise<CallToolOrTaskOutcome>
  public async callToolOrTask(
    params: CallToolRequest['params'],
    options?: RequestOptions & {
      allowInputRequired?: boolean
      toolDefinition?: Tool
      refreshToolDefinition?: () => Promise<Tool | undefined>
    }
  ): Promise<ForwardCallToolOrTaskOutcome> {
    const client = this.requireSupportedClient()
    const mirroringActive = client.getProtocolEra() === 'modern'
    let definition = options?.toolDefinition
    const buildOptions = (): RequestOptions | undefined => {
      if (!mirroringActive || !definition?.inputSchema) return options
      const paramHeaders = buildMcpParamHeadersForSchema(definition.inputSchema, params.arguments)
      if (Object.keys(paramHeaders).length === 0) return options
      return {
        ...options,
        headers: {
          ...paramHeaders,
          ...options?.headers
        }
      }
    }

    const executeCall = () =>
      client.request({ method: 'tools/call', params }, ForwardableCallToolOrTaskSchema, buildOptions())
    const raw = await executeCall().catch(async (error) => {
      if (
        mirroringActive &&
        ProtocolError.isInstance(error) &&
        error.code === MCP_HEADER_MISMATCH_ERROR_CODE &&
        !options?.signal?.aborted
      ) {
        if (options?.refreshToolDefinition) {
          definition = (await options.refreshToolDefinition().catch(() => undefined)) ?? definition
        } else {
          const refreshed = await client
            .listTools(undefined, {
              cacheMode: 'refresh',
              signal: options?.signal,
              timeout: options?.timeout
            })
            .catch(() => undefined)
          definition = refreshed?.tools.find((t) => t.name === params.name) ?? definition
        }
        return executeCall()
      }
      throw error
    })
    if (isInputRequiredResult(raw)) {
      return { kind: 'input_required', result: raw }
    }
    if (isCreateTaskResult(raw)) {
      return { kind: 'task', task: raw }
    }
    return { kind: 'complete', result: raw }
  }

  public async getTask(
    taskId: string,
    paramsMeta?: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<DetailedTask> {
    const client = this.requireSupportedClient()
    return client.request(
      {
        method: TASK_GET_METHOD,
        params: {
          taskId,
          ...(paramsMeta ? { _meta: paramsMeta } : {})
        }
      },
      GetTaskResultSchema,
      options
    )
  }

  public async updateTask(
    taskId: string,
    inputResponses: Record<string, unknown>,
    paramsMeta?: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<void> {
    const client = this.requireSupportedClient()
    await client.request(
      {
        method: TASK_UPDATE_METHOD,
        params: {
          taskId,
          inputResponses,
          ...(paramsMeta ? { _meta: paramsMeta } : {})
        }
      },
      UpdateTaskResultSchema,
      options
    )
  }

  public async cancelTask(
    taskId: string,
    paramsMeta?: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<void> {
    const client = this.requireSupportedClient()
    await client.request(
      {
        method: TASK_CANCEL_METHOD,
        params: {
          taskId,
          ...(paramsMeta ? { _meta: paramsMeta } : {})
        }
      },
      CancelTaskResultSchema,
      options
    )
  }
}
