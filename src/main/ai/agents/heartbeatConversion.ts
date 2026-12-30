/**
 * Startup conversion of the retired Agent heartbeat into ordinary scheduled tasks.
 *
 * A heartbeat was an `agent.task` schedule whose template carried a reserved prompt; each fire
 * read the checklist in the Agent's `heartbeat.md`. Conversion rewrites the schedule in place,
 * so its id, job history, run records and pause state survive: the checklist becomes the prompt
 * and the task continues one conversation. A heartbeat whose checklist is empty, missing or
 * unreadable never called the model, so its schedule is deleted. The file stays on disk unread.
 */

import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { DEFAULT_AGENT_TASK_TIMEOUT_MINUTES } from '@data/services/agentTaskDefaults'
import { agentTaskService, readTaskSessionReuse, writeTaskSessionReuse } from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { loggerService } from '@logger'
import { t } from '@main/i18n'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { JOB_ERROR_CODES } from '@shared/data/api/schemas/jobs'
import { clampSurrogateBoundary } from '@shared/utils/text'

import { agentDataDirectoryPath, assertAgentStorageDirectory } from './agentDataDirectory'

const logger = loggerService.withContext('HeartbeatConversion')

const AGENT_TASK_TYPE = 'agent.task'
/** The prompt that identified a heartbeat schedule and the jobs it enqueued. */
const HEARTBEAT_PROMPT = '__heartbeat__'
const CHECKLIST_FILENAME = 'heartbeat.md'
const MAX_TASK_NAME_LENGTH = 200

/**
 * Whether a prompt is the retired heartbeat's. It stays reserved: startup conversion treats a
 * schedule carrying it as a heartbeat, and a run never sends it to the model.
 */
export function isRetiredHeartbeatPrompt(prompt: unknown): boolean {
  // Heartbeat repair also accepted the reserved prompt with stray whitespace.
  return typeof prompt === 'string' && prompt.trim() === HEARTBEAT_PROMPT
}

type HeartbeatTemplate = { agentId: string; timeoutMinutes?: unknown }

function heartbeatTemplate(value: unknown): HeartbeatTemplate | null {
  if (typeof value !== 'object' || value === null) return null
  const { agentId, prompt } = value as { agentId?: unknown; prompt?: unknown }
  if (typeof agentId !== 'string' || !isRetiredHeartbeatPrompt(prompt)) return null
  return value as HeartbeatTemplate
}

/** The checklist without HTML comments and repeated blank lines, or null when nothing is left. */
export function checklistPrompt(content: string): string | null {
  const text = content
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/\n\s*\n/g, '\n\n')
    .trim()
  // A checklist of just the reserved prompt would convert into a heartbeat again.
  return text.length > 0 && !isRetiredHeartbeatPrompt(text) ? text : null
}

async function readChecklist(agentId: string): Promise<string | null> {
  const root = application.getPath('feature.agents.data')
  const directory = agentDataDirectoryPath(root, agentId)
  const file = path.join(directory, CHECKLIST_FILENAME)
  try {
    await assertAgentStorageDirectory(root, directory, { allowLinkedRoot: true })
    // Windows ignores O_NOFOLLOW, and O_NONBLOCK keeps a FIFO from hanging the open.
    if (process.platform === 'win32' && (await lstat(file)).isSymbolicLink()) return null
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (process.platform === 'win32' ? 0 : constants.O_NONBLOCK)
    const handle = await open(file, flags)
    try {
      if (!(await handle.stat()).isFile()) return null
      return checklistPrompt(await handle.readFile('utf-8'))
    } finally {
      await handle.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn('Heartbeat checklist is unreadable', { agentId, error })
    }
    return null
  }
}

function taskName(agentName: string, taken: Set<string>): string {
  // Schedule names are single-line and trimmed, and a leading `__` is reserved.
  let base = t('agent.task.converted_heartbeat_name', { agentName: agentName.replace(/[\0\t\n\r]+/g, ' ') }).trim()
  while (base.startsWith('__')) base = base.replace(/^_{2,}\s*/, '')
  if (!base)
    base =
      t('agent.task.converted_heartbeat_name', { agentName: '' })
        .trim()
        .replace(/^(?:_{2,}\s*)+/, '') || 'Heartbeat'
  for (let copy = 1; ; copy++) {
    const suffix = copy === 1 ? '' : ` (${copy})`
    const limit = MAX_TASK_NAME_LENGTH - suffix.length
    const name = base.slice(0, clampSurrogateBoundary(base, limit)).trimEnd() + suffix
    if (taken.has(name)) continue
    taken.add(name)
    return name
  }
}

/**
 * Convert every heartbeat schedule into a task, or delete it when its checklist is empty, and
 * cancel heartbeat jobs a previous launch left unfinished. Converted schedules no longer carry the
 * reserved prompt, so a later startup finds nothing to do. Runs before JobManager's startup
 * recovery, so no heartbeat fires or replays in between.
 */
export async function convertHeartbeatSchedules(): Promise<void> {
  const heartbeats = jobScheduleService
    .listAll({ type: AGENT_TASK_TYPE })
    .filter((schedule) => heartbeatTemplate(schedule.jobInputTemplate))
  const leftoverJobIds = jobService
    .getActiveByType(AGENT_TASK_TYPE)
    .filter((job) => heartbeatTemplate(job.input))
    .map((job) => job.id)
  if (heartbeats.length === 0 && leftoverJobIds.length === 0) return

  const db = application.get('DbService')
  // Their input still carries the reserved prompt, which a run would now send as the instruction.
  db.withWriteTx((tx) =>
    jobService.cancelByIdsTx(tx, leftoverJobIds, {
      code: JOB_ERROR_CODES.CANCELLED,
      message: 'The Agent heartbeat was retired',
      retryable: false
    })
  )

  let converted = 0
  let deleted = 0
  for (const schedule of heartbeats) {
    const prompt = await readChecklist(heartbeatTemplate(schedule.jobInputTemplate)!.agentId)
    try {
      const outcome = db.withWriteTx((tx) => {
        const current = jobScheduleService.getByIdTx(tx, schedule.id)
        const template = current && heartbeatTemplate(current.jobInputTemplate)
        if (!current || !template) return null
        const agentName = agentService.getNameIncludingDeletedTx(tx, template.agentId)
        if (prompt === null || agentName === null) {
          agentTaskService.deleteScheduleTx(tx, current.id)
          return 'deleted'
        }
        const taken = new Set(
          jobScheduleService.listAllTx(tx, { type: AGENT_TASK_TYPE }).flatMap((row) => (row.name ? [row.name] : []))
        )
        const { revision } = readTaskSessionReuse(current.metadata)
        application.get('JobManager').updateJobScheduleTx(tx, current.id, {
          name: taskName(agentName, taken),
          jobInputTemplate: {
            agentId: template.agentId,
            prompt,
            timeoutMinutes:
              typeof template.timeoutMinutes === 'number'
                ? template.timeoutMinutes
                : DEFAULT_AGENT_TASK_TIMEOUT_MINUTES,
            workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM },
            reuseRevision: revision
          },
          metadata: writeTaskSessionReuse(current.metadata, { enabled: true, revision })
        })
        return 'converted'
      })
      if (outcome === 'converted') converted++
      if (outcome === 'deleted') deleted++
    } catch (error) {
      logger.error('Failed to convert a heartbeat schedule; retrying at the next startup', error as Error, {
        scheduleId: schedule.id
      })
    }
  }
  logger.info('Converted Agent heartbeats into scheduled tasks', {
    converted,
    deleted,
    cancelledJobs: leftoverJobIds.length
  })
}
