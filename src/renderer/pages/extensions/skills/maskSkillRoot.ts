import { diagnosticErrorFromUnknown } from '@renderer/services/AppErrorContextService'
import { redactSecretLiterals } from '@shared/utils/redaction'

/**
 * Replaces the absolute Skill root in an error with `<skill>` before it reaches error details.
 * Native fs errors echo the absolute Skill path, which home-directory masking misses in a relocated profile.
 */
export function maskSkillRoot(error: unknown, rootPath: string): unknown {
  if (!error) return error
  return redactSecretLiterals(
    diagnosticErrorFromUnknown(error) ?? error,
    [rootPath, rootPath.replace(/\\/g, '/')],
    '<skill>'
  )
}
