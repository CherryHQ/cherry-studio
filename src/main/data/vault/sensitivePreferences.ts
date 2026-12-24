import { sensitivePreferenceScalars } from '@shared/data/preference/vaultPreferences'

import { formatMaskedHint, maskedVaultSecret } from './vaultMask'
import { assertExpectedVaultRef, encodeSecretKey, isVaultRef } from './vaultRefs'

export { isSensitivePreference } from '@shared/data/preference/vaultPreferences'

export function isNewCredential(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !value.startsWith(maskedVaultSecret) && !isVaultRef(value)
}

type VisitSecret = (value: unknown, path: string[]) => unknown

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function mapPreferenceSecrets(key: string, value: unknown, visit: VisitSecret, previous?: unknown): unknown {
  if (sensitivePreferenceScalars.has(key)) return visit(value, [])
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
  return encodeSecretKey([scope, key, ...path])
}

export function projectPreferenceForRenderer(
  key: string,
  stored: unknown,
  hint: (ref: string) => string | null = () => null
): unknown {
  return mapPreferenceSecrets(key, stored, (value) => {
    if (isVaultRef(value)) return hint(value) ?? maskedVaultSecret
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
  writer: { put: (secretKey: string, value: string) => string; remove: (secretKey: string) => void }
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
      if (value === undefined || (value === '' && typeof prior === 'string' && prior !== '')) return prior
      if (isVaultRef(value)) {
        assertExpectedVaultRef(value, 'preferences', secretKey)
        if (value !== prior) throw new Error('Vault reference is absent from the stored preference')
        return value
      }
      if (value === '' || value === null) {
        if (typeof prior === 'string' && prior) writer.remove(secretKey)
        return ''
      }
      if (typeof value !== 'string') throw new Error('Invalid preference credential')
      if (value.startsWith(maskedVaultSecret)) {
        const projected = isVaultRef(prior)
          ? maskedVaultSecret
          : typeof prior === 'string' && prior
            ? formatMaskedHint(prior)
            : null
        if (value !== projected) throw new Error('A masked preference cannot be stored as a credential')
        return prior
      }
      return writer.put(secretKey, value)
    },
    previous
  )
  for (const [secretKey, prior] of previousSlots) {
    if (typeof prior === 'string' && prior) writer.remove(secretKey)
  }
  return transformed
}
