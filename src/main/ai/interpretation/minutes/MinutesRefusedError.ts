import type { MinutesRefusalReason } from '@shared/ai/interpretationMinutes'

/** A run that did not begin. Nothing was sent. */
export class MinutesRefusedError extends Error {
  constructor(readonly reason: MinutesRefusalReason) {
    super(reason)
    this.name = 'MinutesRefusedError'
  }
}
