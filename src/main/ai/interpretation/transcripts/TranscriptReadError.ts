import type { TranscriptErrorReason } from '@shared/ipc/errors/interpretation'

export class TranscriptReadError extends Error {
  constructor(readonly reason: TranscriptErrorReason) {
    super(reason)
    this.name = 'TranscriptReadError'
  }
}
