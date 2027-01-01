import type { MinutesRefusalReason } from '@shared/ai/interpretationMinutes'

/** What was asked for was not done. Nothing was sent. */
export class MinutesRefusedError extends Error {
  constructor(readonly reason: MinutesRefusalReason) {
    super(reason)
    this.name = 'MinutesRefusedError'
  }
}
