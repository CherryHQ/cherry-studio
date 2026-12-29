/** Finalizes a pending assistant placeholder without writing usage/cost. */

import { disposeRetentions } from '@main/ai/contextBuild/toolMediaStore'
import type { Disposable } from '@main/core/lifecycle'
import { messageService } from '@main/data/services/MessageService'
import type { ContextSettingsOverride } from '@shared/data/types/contextSettings'
import type { AssistantTurnOptions, CherryUIMessage } from '@shared/data/types/message'

import type { PersistAssistantInput, PersistenceBackend } from '../PersistenceBackend'
import { trimOversizedToolOutputs } from '../trimToolOutputs'

export interface MessageServiceBackendOptions {
  assistantMessageId: string
  /** Immutable request controls copied from the placeholder and retained across terminal writes. */
  turnOptions?: AssistantTurnOptions
  /** Assistant-layer context-settings override snapshot (taken at prepare time)
   *  — keeps the persist-time trim on the same effective settings as the turn. */
  contextSettingsOverride?: ContextSettingsOverride | null
  /** Post-success hook (topic auto-rename, usage reporting, …). */
  afterPersist?: (finalMessage: CherryUIMessage) => Promise<void>
}

export class MessageServiceBackend implements PersistenceBackend<'sqlite'> {
  readonly kind = 'sqlite'
  readonly assistantMessageId: string
  readonly canPersistEmptyTerminal = true
  readonly afterPersist?: (finalMessage: CherryUIMessage) => Promise<void>

  constructor(private readonly opts: MessageServiceBackendOptions) {
    this.assistantMessageId = opts.assistantMessageId
    this.afterPersist = opts.afterPersist
  }

  async persistAssistant(input: PersistAssistantInput): Promise<{ messageId: string }> {
    const { finalMessage, status, runtimeStats } = input
    // Hold temporary retentions across async media writes until the finalize tx commits chat_message_file_ref.
    const retentions: Disposable[] = []
    try {
      const parts = await trimOversizedToolOutputs(finalMessage?.parts ?? [], this.opts.contextSettingsOverride, {
        retentions
      })
      const saved = messageService.finalizeAssistantMessage(this.opts.assistantMessageId, {
        data: {
          parts,
          ...(this.opts.turnOptions ? { turnOptions: this.opts.turnOptions } : {})
        },
        status,
        runtimeStats,
        answeredModel: finalMessage?.metadata?.answeredModel
      })
      return { messageId: saved.id }
    } finally {
      disposeRetentions(retentions)
    }
  }

  /** Best-effort: flip the placeholder to `error` so a failed persist doesn't leave a frozen `pending` row. */
  markTerminalError(): void {
    messageService.markAssistantMessageTerminalError(this.opts.assistantMessageId)
  }
}
