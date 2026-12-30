import { acpConfigRecord } from '@cherrystudio/agent-runtime-acp/profile'
import type { AcpForkCapabilities, AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

import { kiroInstaller } from './cli'
import { projectKiroToolCall } from './tools'

export { type KiroQuotaIdentity, readKiroSubscriptionUsage } from './accountUsage'
export { kiroInstaller }

function supportsKiroMessageIdFork(forkCapabilities?: AcpForkCapabilities): boolean {
  return acpConfigRecord(forkCapabilities?.meta?.kiro)?.messageId === true
}

export const kiroAcpAdapter: AcpHarnessAdapter = {
  projectToolCall: projectKiroToolCall,
  supportsTurnFork: supportsKiroMessageIdFork,
  validateForkRequest: (forkCapabilities, meta) => {
    const kiro = acpConfigRecord(meta?.kiro)
    if (typeof kiro?.messageId === 'string' && !supportsKiroMessageIdFork(forkCapabilities)) {
      return 'Kiro agent does not advertise messageId fork support'
    }
    return undefined
  },
  bind: ({ agent, sessionId, forkCapabilities }) => {
    let turnMessageId: string | undefined
    const tracksMessageId = supportsKiroMessageIdFork(forkCapabilities)
    return {
      describeCommand: ({ _meta }) => (acpConfigRecord(_meta?.kiro)?.type === 'skill' ? { skill: true } : undefined),
      observeUpdate: (update) => {
        if (!tracksMessageId || update.sessionUpdate !== 'session_info_update') return
        const kiro = acpConfigRecord(update._meta?.kiro)
        if (
          kiro?.kind === 'user_message_id_assigned' &&
          typeof kiro.userMessageId === 'string' &&
          kiro.userMessageId.length > 0
        ) {
          turnMessageId = kiro.userMessageId
        }
      },
      resetTurnForkMeta: () => {
        turnMessageId = undefined
      },
      readTurnForkMeta: () => (turnMessageId ? { kiro: { messageId: turnMessageId } } : undefined),
      steer: {
        whenIdle: 'reject',
        async submit({ inputId, content }) {
          if (content.some((part) => part.type !== 'text')) {
            return {
              status: 'unsupported',
              inputId,
              error: {
                operation: 'steer',
                code: 'unsupported-content',
                message: 'Kiro steer only supports text content'
              }
            }
          }
          const message = content
            .flatMap((part) => (part.type === 'text' ? [part.text] : []))
            .join('\n')
            .trim()
          if (!message) {
            return {
              status: 'rejected',
              inputId,
              error: {
                operation: 'steer',
                code: 'empty-input',
                message: 'Kiro steer requires non-empty text'
              }
            }
          }
          try {
            const response = acpConfigRecord(await agent.request('_session/steer', { sessionId, message }))
            if (response?.queued === true) {
              return { status: 'acknowledged', inputId, facts: ['accepted', 'queued'] }
            }
            if (response?.queued === false) {
              return {
                status: 'rejected',
                inputId,
                error: { operation: 'steer', code: 'refused', message: 'Kiro refused steer' }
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
            error: { operation: 'steer', code: 'missing-receipt', message: 'Kiro did not confirm steer admission' }
          }
        }
      }
    }
  }
}
