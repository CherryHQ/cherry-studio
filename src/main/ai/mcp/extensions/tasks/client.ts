import type { RequestOptions } from '@modelcontextprotocol/client'
import { TasksClientExtension as SdkTasks } from '@modelcontextprotocol/client/ext/tasks'

import { type DetailedTask, parseTaskInputResponses, supportsTasks } from './schemas'

export class TasksClientExtension extends SdkTasks {
  public get supported(): boolean {
    return this.client.getProtocolEra() === 'modern' && supportsTasks(this.client.getServerCapabilities())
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
    await this.update(taskId, parseTaskInputResponses(responses), options)
  }
}
