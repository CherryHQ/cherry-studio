import { isSensitivePreferenceScalar } from '@shared/data/preference/vaultPreferences'
import { MASKED_VAULT_SECRET } from '@shared/utils/vault'
import { encodeVaultSecretKey, isVaultRef } from '@shared/utils/vault'

import { formatMaskedHint } from './vaultMask'

export { isSensitivePreference } from '@shared/data/preference/vaultPreferences'

export function isNewCredential(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !value.startsWith(MASKED_VAULT_SECRET) && !isVaultRef(value)
}

type VisitSecret = (value: unknown, path: string[]) => unknown

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function mapPreferenceSecrets(key: string, value: unknown, visit: VisitSecret, previous?: unknown): unknown {
  if (isSensitivePreferenceScalar(key)) return visit(value, [])
  if (!isRecord(value)) return value
  const prior = isRecord(previous) ? previous : {}
  if (key === 'feature.binary.install_settings') {
    const githubToken = value.githubToken === undefined ? prior.githubToken : value.githubToken
    return { ...value, githubToken: visit(githubToken, ['githubToken']) ?? '' }
  }
  if (key !== 'chat.web_search.provider_overrides' && key !== 'feature.file_processing.overrides') return value
  return Object.fromEntries(
    Object.entries(value).map(([id, entry]) => {
      if (!isRecord(entry)) return [id, entry]
      const priorEntry = prior[id]
      const old = isRecord(priorEntry) ? priorEntry : {}
      const result = { ...entry }
      const apiKeys = entry.apiKeys === undefined ? old.apiKeys : entry.apiKeys
      if (Array.isArray(apiKeys))
        result.apiKeys = apiKeys.flatMap((item, index) => {
          const updated = visit(item, [id, 'apiKeys', String(index)])
          return updated === undefined ? [] : [updated]
        })
      if (key === 'chat.web_search.provider_overrides') {
        const password =
          previous && entry.basicAuthUsername !== old.basicAuthUsername && !isNewCredential(entry.basicAuthPassword)
            ? null
            : entry.basicAuthPassword === undefined
              ? old.basicAuthPassword
              : entry.basicAuthPassword
        result.basicAuthPassword = visit(password, [id, 'basicAuthPassword'])
      }
      return [id, result]
    })
  )
}

export function preferenceSecretKey(scope: string, key: string, path: string[]): string {
  return encodeVaultSecretKey([scope, key, ...path])
}

export function projectPreferenceForRenderer(
  key: string,
  stored: unknown,
  hint: (ref: string) => string | null = () => null
): unknown {
  return mapPreferenceSecrets(key, stored, (value) => {
    if (isVaultRef(value)) return hint(value) ?? MASKED_VAULT_SECRET
    if (typeof value === 'string' && value) return formatMaskedHint(value)
    return value
  })
}

/** Array input uses explicit slot indexes. An omitted field retains its existing slots. */
export function transformPreferenceForStorage(
  scope: string,
  key: string,
  input: unknown,
  previous: unknown,
  write: (secretKey: string, value: string | null | undefined, prior?: string) => string | undefined
): unknown {
  const previousSlots = new Map<string, unknown>()
  mapPreferenceSecrets(key, previous, (value, path) => {
    previousSlots.set(preferenceSecretKey(scope, key, path), value)
    return value
  })
  const transformed = mapPreferenceSecrets(
    key,
    input,
    (value, path) => {
      const secretKey = preferenceSecretKey(scope, key, path)
      const prior = previousSlots.get(secretKey)
      previousSlots.delete(secretKey)
      if (value != null && typeof value !== 'string') throw new Error('Invalid preference credential')
      return write(secretKey, value, typeof prior === 'string' ? prior : undefined) ?? (value === null ? '' : undefined)
    },
    previous
  )
  for (const [secretKey, prior] of previousSlots) {
    if (typeof prior === 'string' && prior) write(secretKey, null, prior)
  }
  return transformed
}
