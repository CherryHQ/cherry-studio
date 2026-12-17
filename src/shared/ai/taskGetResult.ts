import { extractAcpTextFromOutput } from '@cherrystudio/agent-runtime-acp/tools'
import type { LocalAgentPlanEntry } from '@shared/ai/localAgent'
import { isPlainRecord } from '@shared/utils/type'

export interface TaskGetSummary {
  id?: string
  subject: string
  status: LocalAgentPlanEntry['status']
  description?: string
}

export function normalizeTaskStatus(value: unknown): LocalAgentPlanEntry['status'] | undefined {
  switch (value) {
    case 'pending':
      return 'pending'
    case 'in_progress':
    case 'running':
    case 'paused':
      return 'in_progress'
    case 'completed':
      return 'completed'
    case 'error':
    case 'failed':
    case 'killed':
    case 'stopped':
      return 'error'
    default:
      return undefined
  }
}

export function extractTaskGetOutputText(output: unknown): string | undefined {
  const text = extractAcpTextFromOutput(output)
  if (text !== undefined) return text
  if (!isPlainRecord(output)) return
  if (output.type === 'text' && typeof output.text === 'string') return output.text
  return typeof output.output === 'string' ? output.output : undefined
}

export function parseTaskGetResult(output: unknown): TaskGetSummary | undefined {
  if (isPlainRecord(output) && (output.isError === true || output.task === null)) return
  let id: string | undefined
  let subject: string | undefined
  let status: TaskGetSummary['status'] | undefined
  let description: string | undefined
  if (isPlainRecord(output) && isPlainRecord(output.task)) {
    const task = output.task
    for (const value of [task.id, task.taskId, task.task_id]) {
      if ((typeof value === 'string' && value.trim()) || (typeof value === 'number' && Number.isFinite(value))) {
        id = String(value).trim()
        break
      }
    }
    if (typeof task.subject === 'string') subject = task.subject.trim()
    status = normalizeTaskStatus(task.status)
    if (typeof task.description === 'string') description = task.description
  } else {
    const text = extractTaskGetOutputText(output)?.trim()
    if (!text) return
    const header =
      text.match(/^Task #([^\s:]+):[ \t]*([^\r\n]+)/) ??
      text.match(/^Task ID:[ \t]*([^\r\n]+)\r?\nSubject:[ \t]*([^\r\n]+)\r?\nStatus:[ \t]*([^\r\n]+)/)
    if (!header) return
    id = header[1].trim() || undefined
    subject = header[2].trim()
    const rest = text.slice(header[0].length)
    status = normalizeTaskStatus((header[3] ?? rest.match(/^Status:[ \t]*([^\r\n]+)/m)?.[1])?.trim().toLowerCase())
    description = rest.match(/^Description:[ \t]*([\s\S]*)/m)?.[1]
  }
  if (!subject || !status) return
  return { id, subject, status, description }
}
