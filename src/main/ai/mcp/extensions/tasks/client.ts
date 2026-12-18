import {
  type CallToolRequest,
  ProtocolError,
  type RequestOptions,
  type Tool,
  withInputRequired
} from '@modelcontextprotocol/client'
import { TasksClientExtension as SdkTasks } from '@modelcontextprotocol/client/ext/tasks'

import { buildMcpParamHeadersForSchema, MCP_HEADER_MISMATCH_ERROR_CODE } from '../mcpParamHeaders'
import { CallToolOrTaskWireResultSchema, type DetailedTask, TaskInputResponsesSchema, supportsTasks } from './schemas'

const ForwardableCallToolOrTaskSchema = withInputRequired(CallToolOrTaskWireResultSchema)

type ToolOptions = RequestOptions & {
  toolDefinition?: Tool
  refreshToolDefinition: () => Promise<Tool | undefined>
}

export class TasksClientExtension extends SdkTasks {
  public get supported(): boolean {
    return this.client.getProtocolEra() === 'modern' && supportsTasks(this.client.getServerCapabilities())
  }

  public async forwardToolCall(params: CallToolRequest['params'], options: ToolOptions) {
    const { refreshToolDefinition, toolDefinition, ...requestOptions } = options
    const call = (definition?: Tool) => {
      // A gateway must relay input_required to its caller before the tool has a final result.
      const headers = definition ? buildMcpParamHeadersForSchema(definition.inputSchema, params.arguments) : {}
      return this.client.request({ method: 'tools/call', params }, ForwardableCallToolOrTaskSchema, {
        ...requestOptions,
        headers: { ...headers, ...requestOptions.headers }
      })
    }
    try {
      return await call(toolDefinition)
    } catch (error) {
      // When the caller supplies a definition, the SDK leaves cache refresh to that caller.
      if (
        !toolDefinition ||
        requestOptions.signal?.aborted ||
        !ProtocolError.isInstance(error) ||
        error.code !== MCP_HEADER_MISMATCH_ERROR_CODE
      )
        throw error
      return call((await refreshToolDefinition()) ?? toolDefinition)
    }
  }

  async getTask(taskId: string, options?: RequestOptions): Promise<DetailedTask> {
    const task = await this.get(taskId, options)
    if (task.status === 'completed' && task.result.resultType === 'complete') {
      const result = { ...task.result }
      delete result.resultType
      return { ...task, result }
    }
    return task
  }

  async updateTask(taskId: string, responses: Record<string, unknown>, options?: RequestOptions) {
    await this.update(taskId, TaskInputResponsesSchema.parse(responses), options)
  }
}
