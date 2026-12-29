export type SandboxErrorCode =
  | 'INVALID_SPEC'
  | 'BACKEND_UNAVAILABLE'
  | 'SETUP_REQUIRED'
  | 'POLICY_UNSUPPORTED'
  | 'START_FAILED'
  | 'START_TIMEOUT'
  | 'CANCELLED'
  | 'LIMIT_EXCEEDED'
  | 'CHANNEL_FAILED'
  | 'TERMINATION_UNCONFIRMED'
  | 'CLEANUP_FAILED'

export class SandboxError extends Error {
  constructor(
    readonly code: SandboxErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'SandboxError'
  }
}
