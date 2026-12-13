import type { SubagentView } from '@cherrystudio/agent-behavior'
import type { Subagent } from '@cherrystudio/agent-runtime'
import type { AgentTaskEventPartData } from '@shared/data/types/uiParts'

import type { AgentRuntimeEvent } from '../types'
import { childTaskStatus } from './childTaskStatus'

export class PiChildTasks {
  private readonly states = new Map<string, AgentTaskEventPartData>()
  private listed: readonly SubagentView[] = []

  constructor(
    private readonly origin: (id: string) => Subagent['origin'],
    private readonly emit: (event: AgentRuntimeEvent) => void
  ) {}

  status(id: string): AgentTaskEventPartData['status'] | undefined {
    return this.states.get(id)?.status
  }

  /** Background children whose latest native view is still running. */
  running(): string[] {
    return [...this.states.values()]
      .filter((task) => task.isBackgrounded && task.status === 'in_progress')
      .map((task) => task.taskId)
  }

  publish(id: string, status: AgentTaskEventPartData['status'], background?: boolean): void {
    if (this.update(id, status, background) && this.listed.some((view) => view.sessionId === id)) this.list()
  }

  /** Emits the task's changed state; true when this reveals its launching call for the first time. */
  private update(id: string, status: AgentTaskEventPartData['status'], background?: boolean): boolean {
    const origin = this.origin(id)
    const previous = this.states.get(id)
    const isBackgrounded = background ?? previous?.isBackgrounded ?? false
    if (
      previous &&
      previous.status === status &&
      previous.isBackgrounded === isBackgrounded &&
      previous.toolUseId === origin?.toolCallId
    )
      return false
    const data: AgentTaskEventPartData = {
      event: !previous ? 'started' : status === 'in_progress' ? 'updated' : 'notification',
      taskId: id,
      toolUseId: origin?.toolCallId,
      taskType: 'subagent',
      title: origin?.description ?? previous?.title,
      status,
      isBackgrounded
    }
    this.states.set(id, data)
    this.emit({ type: 'background-task-event', data })
    return Boolean(origin?.toolCallId) && previous?.toolUseId !== origin?.toolCallId
  }

  showSubagents(views: readonly SubagentView[], listRunning: boolean): void {
    let revealed = false
    for (const view of views) {
      const status = view.status === 'finished' ? childTaskStatus(view.outcome) : 'in_progress'
      if (
        this.update(view.sessionId, status, true) &&
        this.listed.some(({ sessionId }) => sessionId === view.sessionId)
      )
        revealed = true
    }
    if (listRunning) this.listed = views.filter((view) => view.status !== 'finished')
    if (listRunning || revealed) this.list()
  }

  // A child's origin is known only once it attaches, which can come after the list that named it.
  private list(): void {
    this.emit({
      type: 'background-tasks',
      tasks: this.listed.map((view) => ({
        id: view.sessionId,
        type: 'subagent',
        description: view.description,
        toolCallId: this.origin(view.sessionId)?.toolCallId
      }))
    })
  }
}
