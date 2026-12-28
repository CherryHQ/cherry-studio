import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import type { CompactThread, OperationResult } from '@cherrystudio/agent-runtime'
import type { AcpLaunch, AcpModelSelection, AcpModelSelectionContext } from '@cherrystudio/agent-runtime-acp/profile'
import {
  type AcpBackgroundTask,
  type AcpHarnessAdapter,
  updateAcpCompactionSummary
} from '@cherrystudio/agent-runtime-acp/v1'

import { antigravityCli } from './cli'
import { antigravityPermissions } from './permissions'
import {
  ANTIGRAVITY_UUID_PATTERN,
  AntigravitySubagentBridge,
  type AntigravitySwarmBoardMessage,
  type AntigravitySwarmEvent,
  type AntigravitySwarmMemberSnapshot,
  type AntigravitySwarmPlanSnapshot,
  type AntigravitySwarmPlanThread,
  type AntigravitySwarmWatcher,
  type AntigravityTranscriptWatcher
} from './subagent'
import { projectAntigravityToolCall } from './tools'

export {
  ANTIGRAVITY_UUID_PATTERN,
  AntigravitySubagentBridge,
  type AntigravitySwarmBoardMessage,
  type AntigravitySwarmEvent,
  type AntigravitySwarmMemberSnapshot,
  type AntigravitySwarmPlanSnapshot,
  type AntigravitySwarmPlanThread,
  type AntigravitySwarmWatcher,
  type AntigravityTranscriptWatcher
}

// ACP advertises built-in commands and Skills together without a type discriminator.
const builtinCommands = new Set([
  'add-dir',
  'agents',
  'agy-customizations',
  'antigravity-guide',
  'artifact',
  'boost',
  'branch',
  'browser',
  'btw',
  'changelog',
  'clear',
  'codesearch',
  'compact',
  'config',
  'context',
  'conversation',
  'copy',
  'credits',
  'cs',
  'diff',
  'effort',
  'exit',
  'feedback',
  'fork',
  'goal',
  'grill-me',
  'help',
  'hooks',
  'keybindings',
  'learn',
  'logout',
  'mcp',
  'model',
  'new',
  'open',
  'permissions',
  'plan',
  'plugin',
  'plugins',
  'quota',
  'quit',
  'record',
  'remote-control',
  'rename',
  'resume',
  'rewind',
  'run-workflow',
  'schedule',
  'search',
  'settings',
  'skills',
  'statusline',
  'swarm',
  'switch',
  'tasks',
  'teamwork',
  'title',
  'undo',
  'usage',
  'voice'
])

export type AntigravityCheckpointReader = (
  sessionId: string,
  after?: number
) => { index: number; summary?: string } | undefined

export function antigravitySteersWithPrompt(agentInfo?: { readonly version?: string | null } | null): boolean {
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/.exec(agentInfo?.version?.trim() ?? '')
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 1 || (major === 1 && minor >= 5)
}

function isBackgroundCapableAntigravityTool(update: { readonly kind?: unknown; readonly name?: unknown }): boolean {
  return update.kind === 'execute' || update.name === 'run_command' || update.name === 'schedule'
}

function isWakeCapableAntigravityTool(update: { readonly title?: unknown; readonly name?: unknown }): boolean {
  if (
    update.name === 'swarm' ||
    update.name === 'swarm_wait' ||
    update.name === 'post_message' ||
    update.name === 'read_board' ||
    update.name === 'invoke_subagent'
  ) {
    return true
  }
  return (
    typeof update.title === 'string' &&
    /\b(?:swarm|swarm_wait|post_message|read_board|invoke_subagent)\b/i.test(update.title)
  )
}

type TranscriptLineEvent =
  | { type: 'SYSTEM_MESSAGE'; finishedTaskIds: string[]; clearAll?: boolean }
  | { type: 'BACKGROUND_TASKS_CLEARED' }
  | { type: 'SWARM_WAIT_PARKED' }
  | { type: 'PLANNER_RESPONSE'; done: boolean }
  | { type: 'BACKGROUND_TASK_STARTED'; taskId: string; description?: string; outputFile?: string }

function fileUrlToPathSafe(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined
  try {
    return fileURLToPath(rawUrl)
  } catch {
    return undefined
  }
}

function parseTranscriptWakeLine(line: string): TranscriptLineEvent | undefined {
  const trimmed = line.trim()
  if (!trimmed || !trimmed.startsWith('{')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  if (record.type === 'SYSTEM_MESSAGE') {
    const content = typeof record.content === 'string' ? record.content : ''
    const clearAll = /All your subagents and background tasks have been stopped/i.test(content)
    const finishedTaskIds: string[] = []
    const idMatch = /Task id "([^"]+)" (?:finished|was cancel(?:l)?ed|failed|stopped|timed out|exited)\b/i.exec(content)
    if (idMatch?.[1]) finishedTaskIds.push(idMatch[1])
    if (
      finishedTaskIds.length === 0 &&
      /(?:finished|was cancel(?:l)?ed|failed|stopped|timed out|exited) with result:/i.test(content)
    ) {
      const senderMatch = /\bsender=([^\s\r\n]+)/.exec(content)
      if (senderMatch?.[1] && senderMatch[1] !== 'system') finishedTaskIds.push(senderMatch[1])
    }
    return { type: 'SYSTEM_MESSAGE', finishedTaskIds, ...(clearAll && { clearAll: true }) }
  }
  if (record.type === 'GENERIC') {
    const content = typeof record.content === 'string' ? record.content : ''
    if (
      /^(?:Created At:[^\r\n]*\r?\n)?(?:Completed At:[^\r\n]*\r?\n)?No background tasks are currently running\./.test(
        content
      )
    ) {
      return { type: 'BACKGROUND_TASKS_CLEARED' }
    }
    if (
      (record.status === undefined || record.status === 'DONE') &&
      /^(?:Created At:[^\r\n]*\r?\n)?(?:Completed At:[^\r\n]*\r?\n)?(?:Duration:[^\r\n]*\r?\n)?Waiting for (?:any message|a message that calls on you)/m.test(
        content
      )
    ) {
      return { type: 'SWARM_WAIT_PARKED' }
    }
    if (record.status !== undefined && record.status !== 'RUNNING') return undefined
    const idMatch =
      /^(?:Created At:[^\r\n]*\r?\n)?Tool is running as a background task with task id:\s*([^\s\r\n]+)/.exec(content)
    if (!idMatch?.[1]) return undefined
    const descMatch = /^Task Description:\s*([^\r\n]+)/m.exec(content)
    const logMatch = /^Task logs are available at:\s*(file:\/\/[^\s\r\n]+)/m.exec(content)
    return {
      type: 'BACKGROUND_TASK_STARTED',
      taskId: idMatch[1],
      ...(descMatch?.[1]?.trim() && { description: descMatch[1].trim() }),
      ...(logMatch?.[1] && { outputFile: fileUrlToPathSafe(logMatch[1]) })
    }
  }
  if (record.type === 'PLANNER_RESPONSE') {
    const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : []
    return {
      type: 'PLANNER_RESPONSE',
      done: record.status === 'DONE' && toolCalls.length === 0
    }
  }
  return undefined
}

function backgroundTasksEqual(a: readonly AcpBackgroundTask[], b: readonly AcpBackgroundTask[]): boolean {
  if (a.length !== b.length) return false
  return a.every(
    (task, i) =>
      task.id === b[i]?.id &&
      task.type === b[i]?.type &&
      task.description === b[i]?.description &&
      task.toolCallId === b[i]?.toolCallId &&
      task.outputFile === b[i]?.outputFile
  )
}

function readCommandLine(rawInput: unknown): string | undefined {
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) return undefined
  const record = rawInput as Record<string, unknown>
  const value = record.CommandLine ?? record.command
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function isManageTaskTool(update: { readonly name?: unknown; readonly title?: unknown }): boolean {
  return update.name === 'manage_task' || (typeof update.title === 'string' && /\bmanage_task\b/i.test(update.title))
}

function readManageTaskKillId(rawInput: unknown): string | undefined {
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) return undefined
  const record = rawInput as Record<string, unknown>
  const action = record.Action ?? record.action
  if (typeof action !== 'string' || action.trim().toLowerCase() !== 'kill') return undefined
  const taskId = record.TaskId ?? record.taskId
  return typeof taskId === 'string' && taskId.trim() ? taskId.trim() : undefined
}

export interface AntigravityAdapterOptions {
  readCheckpoint?: AntigravityCheckpointReader
  watchTranscript?: AntigravityTranscriptWatcher
  watchSwarm?: AntigravitySwarmWatcher
}

const messageCommands = new Set([
  'agy-customizations',
  'antigravity-guide',
  'boost',
  'browser',
  'btw',
  'goal',
  'grill-me',
  'learn',
  'plugin',
  'run-workflow',
  'schedule',
  'swarm',
  'teamwork'
])

export function createAntigravityAdapter(
  options?: AntigravityCheckpointReader | AntigravityAdapterOptions
): AcpHarnessAdapter & typeof antigravityPermissions {
  const { readCheckpoint, watchTranscript, watchSwarm } =
    typeof options === 'function' ? { readCheckpoint: options } : (options ?? {})
  return {
    ...antigravityPermissions,
    denialFollowUp: true,
    hostMutations: 'disabled',
    projectToolCall: projectAntigravityToolCall,
    bind({ agent, agentInfo, sessionId, emitUpdate, nativeTurn, backgroundTasks }) {
      const subagents = new AntigravitySubagentBridge(sessionId, emitUpdate, watchTranscript, watchSwarm)
      let advertisesCompact = false
      const seenIds = new Set<string>()
      const activeCommandTools = new Map<string, { title?: string; commandLine?: string }>()
      const pendingKillTasks = new Map<string, string>()
      const activeBackgroundTasks = new Map<string, AcpBackgroundTask>()
      let publishedBackgroundTasks: AcpBackgroundTask[] = []
      let stopWatchingWakeTranscript: (() => void) | undefined
      let sawWakeSystemMessage = false
      let pending:
        | { id?: string; status?: 'completed' | 'failed' | 'cancelled'; error?: string; summary?: string }
        | undefined
      const flushBackgroundTasks = () => {
        if (!backgroundTasks) return
        const next = [...activeBackgroundTasks.values()]
        if (backgroundTasksEqual(publishedBackgroundTasks, next)) return
        publishedBackgroundTasks = next
        backgroundTasks(next)
      }
      const matchCommandToolCallId = (description?: string): string | undefined => {
        const linked = new Set([...activeBackgroundTasks.values()].map((task) => task.toolCallId).filter(Boolean))
        const candidates = [...activeCommandTools.entries()].filter(([toolCallId]) => !linked.has(toolCallId))
        if (candidates.length === 0) return undefined
        if (description) {
          const exact = candidates.find(([, info]) => info.commandLine === description || info.title === description)
          if (exact) return exact[0]
        }
        return candidates.length === 1 ? candidates[0][0] : undefined
      }
      const clearAllBackgroundTasks = () => {
        for (const task of activeBackgroundTasks.values()) {
          if (task.toolCallId) activeCommandTools.delete(task.toolCallId)
        }
        activeBackgroundTasks.clear()
      }
      const ensureWakeTranscriptWatcher = () => {
        if (
          stopWatchingWakeTranscript ||
          !watchTranscript ||
          (!nativeTurn && !backgroundTasks) ||
          !ANTIGRAVITY_UUID_PATTERN.test(sessionId)
        ) {
          return
        }
        stopWatchingWakeTranscript = watchTranscript(sessionId, (lines) => {
          for (const line of lines) {
            const parsed = parseTranscriptWakeLine(line)
            if (!parsed) continue
            if (parsed.type === 'BACKGROUND_TASK_STARTED') {
              activeBackgroundTasks.set(parsed.taskId, {
                id: parsed.taskId,
                type: 'local_bash',
                description: parsed.description ?? parsed.taskId,
                ...(parsed.outputFile && { outputFile: parsed.outputFile })
              })
            } else if (parsed.type === 'BACKGROUND_TASKS_CLEARED') {
              clearAllBackgroundTasks()
            } else if (parsed.type === 'SYSTEM_MESSAGE') {
              if (parsed.clearAll) {
                clearAllBackgroundTasks()
              } else {
                sawWakeSystemMessage = true
                for (const taskId of parsed.finishedTaskIds) {
                  const removed = activeBackgroundTasks.get(taskId)
                  if (removed?.toolCallId) activeCommandTools.delete(removed.toolCallId)
                  activeBackgroundTasks.delete(taskId)
                }
              }
            } else if (
              sawWakeSystemMessage &&
              ((parsed.type === 'PLANNER_RESPONSE' && parsed.done) || parsed.type === 'SWARM_WAIT_PARKED')
            ) {
              sawWakeSystemMessage = false
              nativeTurn?.({ state: 'finished', sessionId, id: '*' })
            }
          }
          for (const [taskId, task] of activeBackgroundTasks) {
            if (task.toolCallId) continue
            const toolCallId = matchCommandToolCallId(task.description)
            if (!toolCallId) continue
            const toolMeta = activeCommandTools.get(toolCallId)
            activeBackgroundTasks.set(taskId, {
              ...task,
              description:
                task.description === taskId
                  ? (toolMeta?.title ?? toolMeta?.commandLine ?? task.description)
                  : task.description,
              toolCallId
            })
          }
          flushBackgroundTasks()
        })
      }
      const failure = (status: 'rejected' | 'unknown', code: string, message: string): OperationResult<void> => ({
        status,
        error: { operation: 'compact', code, message }
      })
      const compact: CompactThread = async () => {
        if (!advertisesCompact) return failure('rejected', 'unsupported', 'Antigravity did not advertise /compact')
        const operation: NonNullable<typeof pending> = {}
        pending = operation
        try {
          const before = readCheckpoint?.(sessionId)?.index
          const response = await agent.request('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text: '/compact' }]
          })
          await setImmediate()
          if (response.stopReason === 'cancelled' || operation.status === 'cancelled')
            return failure('rejected', 'cancelled', 'Antigravity compaction was cancelled')
          if (operation.status === 'failed')
            return failure('rejected', 'failed', operation.error ?? 'Antigravity compaction failed')
          if (response.stopReason !== 'end_turn')
            return failure('rejected', 'stopped', 'Antigravity stopped before finishing compaction')
          const checkpoint =
            before !== undefined && operation.status !== 'completed' ? readCheckpoint?.(sessionId, before) : undefined
          if (operation.status === 'completed' || checkpoint) {
            const summary = operation.summary ?? checkpoint?.summary
            return { status: 'confirmed', value: summary ? { summary } : undefined }
          }
          return failure('unknown', 'missing-receipt', 'Antigravity did not confirm compaction')
        } catch (error) {
          return failure(
            'unknown',
            'missing-receipt',
            error instanceof Error ? error.message : 'Antigravity did not confirm compaction'
          )
        } finally {
          pending = undefined
        }
      }
      return {
        describeCommand: ({ name }) => {
          if (name === 'compact') return { argsAsMessage: true }
          if (messageCommands.has(name)) return { submitAsMessage: true }
          return builtinCommands.has(name) ? undefined : { skill: true }
        },
        compact,
        postSettleContinuation: true,
        steersWithPrompt: antigravitySteersWithPrompt(agentInfo),
        observeUpdate(update) {
          subagents.observeUpdate(update)
          if (
            (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
            isBackgroundCapableAntigravityTool(update)
          ) {
            if (update.status === 'completed' || update.status === 'failed') {
              activeCommandTools.delete(update.toolCallId)
              for (const [taskId, task] of activeBackgroundTasks) {
                if (task.toolCallId === update.toolCallId) activeBackgroundTasks.delete(taskId)
              }
              flushBackgroundTasks()
            } else {
              const prev = activeCommandTools.get(update.toolCallId)
              activeCommandTools.set(update.toolCallId, {
                title: (typeof update.title === 'string' && update.title.trim()) || prev?.title,
                commandLine: readCommandLine(update.rawInput) ?? prev?.commandLine
              })
            }
            ensureWakeTranscriptWatcher()
          } else if (
            (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
            isWakeCapableAntigravityTool(update)
          ) {
            ensureWakeTranscriptWatcher()
          } else if (
            update.sessionUpdate === 'tool_call_update' &&
            (update.status === 'completed' || update.status === 'failed') &&
            activeCommandTools.delete(update.toolCallId)
          ) {
            for (const [taskId, task] of activeBackgroundTasks) {
              if (task.toolCallId === update.toolCallId) activeBackgroundTasks.delete(taskId)
            }
            flushBackgroundTasks()
          }
          if (
            (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
            (isManageTaskTool(update) || pendingKillTasks.has(update.toolCallId))
          ) {
            const killId = readManageTaskKillId(update.rawInput)
            if (killId) pendingKillTasks.set(update.toolCallId, killId)
            if (update.status === 'completed') {
              const targetId = pendingKillTasks.get(update.toolCallId)
              pendingKillTasks.delete(update.toolCallId)
              if (targetId) {
                const removed = activeBackgroundTasks.get(targetId)
                if (removed?.toolCallId) activeCommandTools.delete(removed.toolCallId)
                if (activeBackgroundTasks.delete(targetId)) flushBackgroundTasks()
              }
            } else if (update.status === 'failed') {
              pendingKillTasks.delete(update.toolCallId)
            }
          }
          if (update.sessionUpdate === 'available_commands_update') {
            advertisesCompact = update.availableCommands.some(({ name }) => name === 'compact')
          } else if (
            update.sessionUpdate === 'compaction_update' ||
            update.sessionUpdate === 'compaction_summary_chunk'
          ) {
            const { compactionId } = update
            if (pending && !seenIds.has(compactionId)) pending.id ??= compactionId
            seenIds.add(compactionId)
            if (pending?.id === compactionId) {
              pending.summary = updateAcpCompactionSummary(pending.summary, update)
              if (
                update.sessionUpdate === 'compaction_update' &&
                !pending.status &&
                (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled')
              ) {
                pending.status = update.status
                pending.error = update.error ?? undefined
              }
            }
          }
        },
        close() {
          stopWatchingWakeTranscript?.()
          stopWatchingWakeTranscript = undefined
          activeCommandTools.clear()
          pendingKillTasks.clear()
          activeBackgroundTasks.clear()
          flushBackgroundTasks()
          subagents.close()
        }
      }
    }
  }
}

export const antigravityPreset = {
  id: antigravityCli.id,
  protocol: createAntigravityAdapter(),
  selectModel(
    configured: string | undefined,
    launch: AcpLaunch,
    context?: AcpModelSelectionContext
  ): AcpModelSelection {
    if (context?.unsupported && !context.required) return {}
    return { model: configured ?? launch.nativeModel }
  }
}

export { readAntigravitySubscriptionUsage } from './accountUsage'
