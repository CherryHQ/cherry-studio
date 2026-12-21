import { SandboxError, type SandboxErrorCode } from '../../host/SandboxError.js'

interface MxcErrorShape {
  code: string
  message: string
  operation?: string
  nativeCode?: string
  remediation?: string
}

function asMxcErrorShape(error: unknown): MxcErrorShape | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as Record<string, unknown>
  if (typeof record.code !== 'string' || typeof record.message !== 'string') return undefined
  return {
    code: record.code,
    message: record.message,
    operation: typeof record.operation === 'string' && record.operation ? record.operation : undefined,
    nativeCode: typeof record.nativeCode === 'string' && record.nativeCode ? record.nativeCode : undefined,
    remediation: typeof record.remediation === 'string' && record.remediation ? record.remediation : undefined
  }
}

/**
 * Formats an MXC or unknown error without leaking `details`, which MXC warns may carry raw policy
 * paths.
 */
export function formatMxcError(error: unknown): string {
  if (error instanceof SandboxError) return error.message
  const mxc = asMxcErrorShape(error)
  if (mxc) {
    const meta = [mxc.code, mxc.operation, mxc.nativeCode].filter(Boolean).join(', ')
    const withMeta = meta ? `${mxc.message} (${meta})` : mxc.message
    return mxc.remediation ? `${withMeta}. ${mxc.remediation}` : withMeta
  }
  return String(error)
}

export function toSandboxError(error: unknown, fallbackCode: SandboxErrorCode): SandboxError {
  if (error instanceof SandboxError) return error
  const mxc = asMxcErrorShape(error)
  if (!mxc) return new SandboxError(fallbackCode, formatMxcError(error))
  let mappedCode: SandboxErrorCode = fallbackCode
  switch (mxc.code) {
    case 'policy_validation':
    case 'unsupported_containment':
    case 'unsupported_phase':
      mappedCode = 'POLICY_UNSUPPORTED'
      break
    case 'backend_unavailable':
      mappedCode = 'BACKEND_UNAVAILABLE'
      break
    case 'malformed_request':
      mappedCode = 'INVALID_SPEC'
      break
    default:
      mappedCode = fallbackCode
  }
  return new SandboxError(mappedCode, formatMxcError(error))
}
