import { getSafeLocalErrorMessage } from '@shared/utils/localError'

/**
 * Local storage/projection invariant violation that must never be misclassified
 * as a provider or network stream interruption.
 */
export class LocalInvariantError extends Error {
  readonly errorSource = 'local' as const

  constructor(
    readonly kind: string,
    message: string
  ) {
    super(getSafeLocalErrorMessage(message))
    this.name = 'LocalInvariantError'
  }
}
