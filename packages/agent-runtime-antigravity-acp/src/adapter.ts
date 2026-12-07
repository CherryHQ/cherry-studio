import { setImmediate } from 'node:timers/promises'

import type { CompactThread, OperationResult } from '@cherrystudio/agent-runtime'
import { type AcpHarnessAdapter, updateAcpCompactionSummary } from '@cherrystudio/agent-runtime-acp/v1'

import { antigravityCli } from './cli'
import { antigravityPermissions } from './permissions'
import { ANTIGRAVITY_UUID_PATTERN, AntigravitySubagentBridge, type AntigravityTranscriptWatcher } from './subagent'

export { ANTIGRAVITY_UUID_PATTERN, AntigravitySubagentBridge, type AntigravityTranscriptWatcher }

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

export interface AntigravityAdapterOptions {
  readCheckpoint?: AntigravityCheckpointReader
  watchTranscript?: AntigravityTranscriptWatcher
}

export function createAntigravityAdapter(
  options?: AntigravityCheckpointReader | AntigravityAdapterOptions
): AcpHarnessAdapter & typeof antigravityPermissions {
  const { readCheckpoint, watchTranscript } =
    typeof options === 'function' ? { readCheckpoint: options } : (options ?? {})
  return {
    ...antigravityPermissions,
    hostMutations: 'disabled',
    bind({ agent, agentInfo, sessionId, emitUpdate }) {
      const subagents = new AntigravitySubagentBridge(sessionId, emitUpdate, watchTranscript)
      let advertisesCompact = false
      const seenIds = new Set<string>()
      let pending:
        | { id?: string; status?: 'completed' | 'failed' | 'cancelled'; error?: string; summary?: string }
        | undefined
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
          return builtinCommands.has(name) ? undefined : { skill: true }
        },
        compact,
        steersWithPrompt: antigravitySteersWithPrompt(agentInfo),
        observeUpdate(update) {
          subagents.observeUpdate(update)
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
          subagents.close()
        }
      }
    }
  }
}

export const antigravityPreset = {
  id: antigravityCli.id,
  protocol: createAntigravityAdapter()
}
