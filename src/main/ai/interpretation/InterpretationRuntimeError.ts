import { interpretationErrorCodes, type InterpretationErrorReason } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'

export class InterpretationRuntimeError extends Error {
  constructor(readonly reason: InterpretationErrorReason) {
    super(reason)
    this.name = 'InterpretationRuntimeError'
  }
}

/** An error without a known reason came from an engine: the service itself always names one. */
export function interpretationErrorReason(error: unknown): InterpretationErrorReason {
  return error instanceof InterpretationRuntimeError ? error.reason : 'engine_failed'
}

export function interpretationIpcError(error: unknown): IpcError {
  const reason = interpretationErrorReason(error)
  return new IpcError(interpretationErrorCodes[reason], reason, { reason })
}
