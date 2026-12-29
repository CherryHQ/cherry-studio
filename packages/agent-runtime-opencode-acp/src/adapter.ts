import { setImmediate } from 'node:timers/promises'

import * as z from 'zod'

import { jsonModelField } from '@cherrystudio/agent-runtime-acp/profile'
import {
  type AcpHarnessAdapter,
  type AcpHarnessSession,
  updateAcpCompactionSummary
} from '@cherrystudio/agent-runtime-acp/v1'
import { runUsageCommand, type LaunchSpec, type SpawnStdio } from '@cherrystudio/agent-runtime/stdio'

import { projectOpenCodeToolCall } from './tools'

export const openCodeModelProfile = jsonModelField('opencode-config', 'model')
export const kiloModelProfile = jsonModelField('kilo-config', 'model')
export const mimoCodeModelProfile = jsonModelField('mimocode-config', 'model')

const kiloSkills = z.array(z.object({ name: z.string(), description: z.string() }))

export async function readKiloSkills(launch: LaunchSpec, spawn: SpawnStdio, signal: AbortSignal) {
  const result = await runUsageCommand(
    { ...launch, args: ['debug', 'skill'] },
    spawn,
    AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    8 * 1024 * 1024
  )
  return result.ok ? kiloSkills.parse(JSON.parse(result.stdout)) : []
}

const openCodeMessageCommands = new Set(['automation', 'init', 'review'])

const describeOpenCodeCommand: NonNullable<AcpHarnessSession['describeCommand']> = ({ name }) => {
  if (name === 'compact') return { argsAsMessage: true }
  if (openCodeMessageCommands.has(name)) return { submitAsMessage: true }
  return undefined
}

const kiloMessageCommands = new Set(['handoff', 'init', 'review'])

export const kiloAcpAdapter: AcpHarnessAdapter = {
  projectToolCall: projectOpenCodeToolCall,
  bind: () => ({
    describeCommand: ({ name }) => {
      if (name === 'compact') return { argsAsMessage: true }
      if (kiloMessageCommands.has(name)) return { submitAsMessage: true }
      return undefined
    }
  })
}

const mimoCodeMessageCommands = new Set(['init', 'review'])

export const mimoCodeAcpAdapter: AcpHarnessAdapter = {
  projectToolCall: projectOpenCodeToolCall,
  bind: () => ({
    describeCommand: ({ name }) => {
      if (name === 'compact') return { argsAsMessage: true }
      if (mimoCodeMessageCommands.has(name)) return { submitAsMessage: true }
      return undefined
    }
  })
}

export const openCodeAcpAdapter: AcpHarnessAdapter = {
  projectToolCall: projectOpenCodeToolCall,
  bind({ agent, sessionId, initializeMetadata }) {
    const steering = initializeMetadata?.steering
    if (!steering || typeof steering !== 'object' || !('supported' in steering) || steering.supported !== true)
      return { describeCommand: describeOpenCodeCommand }

    const seenCompactionIds = new Set<string>()
    let pending:
      | { messageId?: string; outcome?: 'completed' | 'failed' | 'cancelled'; error?: string; summary?: string }
      | undefined
    return {
      describeCommand: describeOpenCodeCommand,
      steer: {
        whenIdle: 'reject',
        async submit({ inputId, content }) {
          try {
            const response: unknown = await agent.request('_session/steering', { sessionId, prompt: content })
            if (response && typeof response === 'object' && 'outcome' in response) {
              if (response.outcome === 'injected')
                return { status: 'acknowledged', inputId, facts: ['accepted', 'placed'] }
              if (response.outcome === 'promptRequired')
                return {
                  status: 'rejected',
                  inputId,
                  error: { operation: 'steer', code: 'no-active-turn', message: 'OpenCode requires a new prompt' }
                }
            }
          } catch (error) {
            if (error instanceof Error && 'code' in error && (error.code === -32601 || error.code === -32602))
              return {
                status: 'rejected',
                inputId,
                error: { operation: 'steer', code: 'refused', message: error.message }
              }
          }
          return {
            status: 'unknown',
            inputId,
            error: { operation: 'steer', code: 'missing-receipt', message: 'OpenCode did not confirm steer admission' }
          }
        }
      },
      observeUpdate(update) {
        if (update.sessionUpdate === 'compaction_update' || update.sessionUpdate === 'compaction_summary_chunk') {
          if (pending && !seenCompactionIds.has(update.compactionId)) pending.messageId ??= update.compactionId
          seenCompactionIds.add(update.compactionId)
          if (pending?.messageId === update.compactionId) {
            pending.summary = updateAcpCompactionSummary(pending.summary, update)
            if (
              update.sessionUpdate === 'compaction_update' &&
              !pending.outcome &&
              (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled')
            ) {
              pending.outcome = update.status
              pending.error = update.error ?? undefined
            }
          }
          return
        }
        if (!pending) return
        const marker = update._meta?.['opencode/compaction']
        if (
          !marker ||
          typeof marker !== 'object' ||
          !('reason' in marker) ||
          marker.reason !== 'manual' ||
          !('messageId' in marker) ||
          typeof marker.messageId !== 'string' ||
          !('status' in marker)
        )
          return
        if (marker.status === 'started') pending.messageId ??= marker.messageId
        if (pending.messageId === marker.messageId && (marker.status === 'completed' || marker.status === 'failed'))
          pending.outcome ??= marker.status
      },
      async compact() {
        const operation: NonNullable<typeof pending> = {}
        pending = operation
        try {
          await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '/compact' }] })
          // The ACP router can yield between notifications and the prompt response.
          await setImmediate()
          if (operation.outcome === 'completed')
            return { status: 'confirmed', value: operation.summary ? { summary: operation.summary } : undefined }
          if (operation.outcome === 'failed' || operation.outcome === 'cancelled')
            return {
              status: 'rejected',
              error: {
                operation: 'compact',
                code: operation.outcome,
                message: operation.error ?? 'OpenCode compaction ' + operation.outcome
              }
            }
          return {
            status: 'unknown',
            error: { operation: 'compact', code: 'missing-receipt', message: 'OpenCode did not confirm compaction' }
          }
        } catch (error) {
          return {
            status: 'unknown',
            error: {
              operation: 'compact',
              code: 'missing-receipt',
              message: error instanceof Error ? error.message : 'OpenCode did not confirm compaction'
            }
          }
        } finally {
          pending = undefined
        }
      }
    }
  }
}

export { readOpenCodeGoSubscriptionUsage } from './accountUsage'
export { readOpenCodeSkills } from './openCodeSkills'
