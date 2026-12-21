import { getToolName, isDataUIPart, isToolUIPart } from 'ai'

import { messagePartsAt, type MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { AgentSessionTaskEvents } from '@shared/ai/agentSessionBackgroundTasks'
import { REPORT_ARTIFACTS_TOOL_NAME, reportArtifactsInputSchema } from '@shared/ai/builtinTools'
import { LocalAgentPlanSchema } from '@shared/ai/localAgent'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import type { AgentTaskEventPartData } from '@shared/data/types/uiParts'

import { hasPartParentToolCallId } from '../toolParentMetadata'

/**
 * An item on the main agent's own plan, projected onto `data-agent-plan` entries by
 * the main-process runtime/session layer (covering Codex, ACP, TodoWrite, and task-ledger tools).
 * Completion is meaningful here, so this is the only list with a done/total ratio.
 */
export interface AgentStatusTask {
  id: string
  title: string
  status: 'pending' | 'in_progress' | 'completed' | 'error'
  activeText?: string
}

/**
 * A process the run spawned — a subagent, shell or workflow — reported through the SDK's task
 * lifecycle events. It either runs or it settles; a done/total ratio over these would be
 * meaningless, which is why they are kept apart from the plan above.
 */
export interface AgentRunTask {
  id: string
  toolUseId?: string
  title: string
  status: 'pending' | 'in_progress' | 'completed' | 'stopped' | 'error'
  activeText?: string
  /** SDK task type, e.g. 'subagent' | 'shell' | 'local_workflow'. */
  taskType?: string
  subagentType?: string
  workflowName?: string
  summary?: string
  lastToolName?: string
  outputFile?: string
  canStop?: boolean
  usage?: AgentTaskEventPartData['usage']
}

/** A final deliverable file the agent declared via the `report_artifacts` tool. */
export interface AgentArtifactFile {
  toolCallId: string
  path: string
  name: string
  description?: string
}

/**
 * Ground truth for "is this run task actually still running". A row's own events cannot answer it:
 * an interrupted turn, a crash or an app restart leaves the last event at `in_progress` forever.
 */
export interface AgentRunLiveness {
  /** Assistant message ids whose own turn is still pending. */
  activeMessageIds: ReadonlySet<string>
  /** Task ids currently present in the runtime's background-task membership snapshot. */
  liveBackgroundTaskIds: ReadonlySet<string>
}

export interface AgentRightPaneStatus {
  tasks: AgentStatusTask[]
  completedTaskCount: number
  totalTaskCount: number
  isTaskPlanActive: boolean
  runTasks: AgentRunTask[]
  artifacts: AgentArtifactFile[]
}

export function isAgentStatusPart(part: CherryMessagePart): boolean {
  if (part.type === 'data-agent-task-event' || part.type === 'data-agent-plan') return true
  if (!isToolUIPart(part)) return false
  return isReportArtifactsTool(getToolName(part).trim())
}

type AgentPlanUpdate =
  | { kind: 'entries'; planId?: string; tasks: AgentStatusTask[] }
  | { kind: 'removed'; planId?: string }

function getAgentPlanUpdate(part: CherryMessagePart): AgentPlanUpdate | undefined {
  if (part.type !== 'data-agent-plan') return undefined
  const parsed = LocalAgentPlanSchema.safeParse(part.data)
  if (!parsed.success) return undefined

  const planId = 'id' in part && typeof part.id === 'string' ? part.id : undefined
  if (parsed.data.removed === true) {
    return { kind: 'removed', planId }
  }
  if (!Array.isArray(parsed.data.entries)) return undefined

  const tasks: AgentStatusTask[] = parsed.data.entries.flatMap((entry, index) => {
    const title = entry.content.trim()
    if (!title) return []
    const activeText = entry.activeForm?.trim() || undefined
    return [
      {
        id: entry.id ?? `plan:${planId ?? 'default'}:${index}:${title}`,
        title,
        status: entry.status,
        ...(activeText ? { activeText } : {})
      }
    ]
  })
  return { kind: 'entries', planId, tasks }
}

const RUN_TASK_TERMINAL_STATUSES = new Set<AgentRunTask['status']>(['completed', 'stopped', 'error'])

function isPlaceholderTaskTitle(title: string | undefined, taskId: string): boolean {
  const trimmed = title?.trim()
  return !trimmed || trimmed === taskId || trimmed.toLowerCase() === 'subagent'
}

function applyAgentTaskEvent(
  runTaskMap: Map<string, AgentRunTask>,
  data: AgentTaskEventPartData,
  originMessageId?: string,
  originMessageIds?: Map<string, string>
): void {
  const existing = runTaskMap.get(data.taskId)
  // A completion's summary is prose, not a name — it must never become the row title.
  const incomingTitle = data.title?.trim() || data.description?.trim()
  const title =
    existing && !isPlaceholderTaskTitle(existing.title, data.taskId)
      ? existing.title
      : incomingTitle || existing?.title || data.taskId

  // Events reach this map from two orderings (message parts, then the late-event cache), so a stale
  // pre-completion event can apply after the completion did. A settled task never resurrects.
  const incoming = data.status ?? existing?.status ?? 'pending'
  const status =
    existing && RUN_TASK_TERMINAL_STATUSES.has(existing.status) && !RUN_TASK_TERMINAL_STATUSES.has(incoming)
      ? existing.status
      : incoming
  const activeText = data.activeText ?? data.description ?? existing?.activeText

  runTaskMap.set(data.taskId, {
    id: data.taskId,
    toolUseId: data.toolUseId ?? existing?.toolUseId,
    title,
    activeText,
    status,
    taskType: data.taskType ?? existing?.taskType,
    subagentType: data.subagentType ?? existing?.subagentType,
    workflowName: data.workflowName ?? existing?.workflowName,
    summary: data.summary ?? existing?.summary,
    lastToolName: data.lastToolName ?? existing?.lastToolName,
    outputFile: data.outputFile ?? existing?.outputFile,
    canStop: data.canStop ?? existing?.canStop,
    usage: data.usage ?? existing?.usage
  })
  if (originMessageId && !originMessageIds?.has(data.taskId)) {
    originMessageIds?.set(data.taskId, originMessageId)
  }
}

function isReportArtifactsTool(toolName: string | undefined): boolean {
  return toolName === REPORT_ARTIFACTS_TOOL_NAME || (toolName?.endsWith(`__${REPORT_ARTIFACTS_TOOL_NAME}`) ?? false)
}

function getPathBasename(path: string): string {
  const segments = path
    .trim()
    .split(/[/\\]+/)
    .filter(Boolean)
  return segments.at(-1) ?? path
}

export function buildAgentRightPaneStatus(
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows,
  /**
   * Latest per-task lifecycle edge for the current CLI process. Applied last by task id so a
   * background task's completion settles the row the transcript parts built.
   */
  lateTaskEvents: AgentSessionTaskEvents = {},
  /** Omitted means "trust the events" — production always passes it. */
  liveness?: AgentRunLiveness
): AgentRightPaneStatus {
  let planTasks: AgentStatusTask[] | undefined
  let activeAgentPlanId: string | undefined
  let taskPlanMessageId: string | undefined
  const runTaskMap = new Map<string, AgentRunTask>()
  const runTaskOriginMessageIds = new Map<string, string>()
  const artifactByPath = new Map<string, AgentArtifactFile>()

  for (const message of messages) {
    const parts = messagePartsAt(partsByMessageId, message.id) ?? message.parts ?? []
    parts.forEach((part, partIndex) => {
      if (isDataUIPart(part) && part.type === 'data-agent-task-event') {
        applyAgentTaskEvent(runTaskMap, part.data, message.id, runTaskOriginMessageIds)
        return
      }

      if (isDataUIPart(part) && part.type === 'data-agent-plan') {
        if (!hasPartParentToolCallId(part)) {
          const planUpdate = getAgentPlanUpdate(part)
          if (planUpdate?.kind === 'entries') {
            planTasks = planUpdate.tasks
            activeAgentPlanId = planUpdate.planId
            taskPlanMessageId = message.id
          } else if (
            planUpdate?.kind === 'removed' &&
            planTasks !== undefined &&
            (planUpdate.planId === undefined || planUpdate.planId === activeAgentPlanId)
          ) {
            planTasks = []
            activeAgentPlanId = undefined
            taskPlanMessageId = message.id
          }
        }
        return
      }

      if (!isToolUIPart(part)) return
      const toolName = getToolName(part).trim()
      const fallbackId = part.toolCallId || `${message.id}-${partIndex}`

      if (isReportArtifactsTool(toolName)) {
        const parsed = reportArtifactsInputSchema.safeParse(part.input)
        if (parsed.success) {
          for (const artifact of parsed.data.artifacts) {
            const path = artifact.path.trim()
            if (!path) continue
            artifactByPath.set(path, {
              toolCallId: fallbackId,
              path,
              name: getPathBasename(path),
              description: artifact.description
            })
          }
        }
      }
    })
  }

  for (const data of Object.values(lateTaskEvents)) {
    applyAgentTaskEvent(runTaskMap, data)
  }

  // A run only settles if its completion event arrives; an interrupted turn, a crashed CLI or an
  // app restart means it never will. Foreground liveness belongs to the originating assistant row,
  // while background liveness comes only from the runtime's current background-task membership snapshot.
  if (liveness) {
    for (const [id, task] of runTaskMap) {
      if (RUN_TASK_TERMINAL_STATUSES.has(task.status)) continue
      const originMessageId = runTaskOriginMessageIds.get(id)
      if (
        (originMessageId && liveness.activeMessageIds.has(originMessageId)) ||
        liveness.liveBackgroundTaskIds.has(id)
      ) {
        continue
      }
      runTaskMap.set(id, { ...task, status: 'pending', activeText: undefined })
    }
  }

  // Spawned runs own IDs shared with task-ledger rows; filter any collision out of the plan.
  const isTaskPlanActive =
    taskPlanMessageId !== undefined && (!liveness || liveness.activeMessageIds.has(taskPlanMessageId))
  const tasks = (planTasks ?? [])
    .filter((task) => !runTaskMap.has(task.id))
    .map(
      (task): AgentStatusTask =>
        !isTaskPlanActive && task.status === 'in_progress'
          ? { ...task, status: 'pending', activeText: undefined }
          : task
    )
  const completedTaskCount = tasks.filter((task) => task.status === 'completed').length

  return {
    tasks,
    completedTaskCount,
    totalTaskCount: tasks.length,
    isTaskPlanActive,
    runTasks: Array.from(runTaskMap.values()),
    artifacts: Array.from(artifactByPath.values())
  }
}
