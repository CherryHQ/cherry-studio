import {
  isSensitivePreferenceScalar,
  type SensitiveStructuredPreference
} from '@shared/data/preference/vaultPreferences'
import { MASKED_VAULT_SECRET, encodeVaultSecretKey, isCredentialPlaceholder } from '@shared/utils/vault'

export { isSensitivePreference } from '@shared/data/preference/vaultPreferences'

export function isNewCredential(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !isCredentialPlaceholder(value)
}

type VisitSecret = (value: unknown, path: string[]) => unknown

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type PreferenceObject = Record<string, unknown>
type SecretHandler = (value: PreferenceObject, visit: VisitSecret, previous?: PreferenceObject) => unknown

const handlers: Record<SensitiveStructuredPreference, SecretHandler> = {
  'feature.binary.install_settings': (value, visit, previous) => {
    const githubToken = value.githubToken === undefined ? previous?.githubToken : value.githubToken
    return { ...value, githubToken: visit(githubToken, ['githubToken']) ?? '' }
  },
  'chat.web_search.provider_overrides': (value, visit, previous) => mapOverrides(value, visit, previous, true),
  'feature.file_processing.overrides': (value, visit, previous) => mapOverrides(value, visit, previous, false)
}

export function mapPreferenceSecrets(key: string, value: unknown, visit: VisitSecret, previous?: unknown): unknown {
  if (isSensitivePreferenceScalar(key)) return visit(value, [])
  if (!isRecord(value) || !Object.hasOwn(handlers, key)) return value
  return handlers[key as SensitiveStructuredPreference](value, visit, isRecord(previous) ? previous : undefined)
}

function mapOverrides(
  value: PreferenceObject,
  visit: VisitSecret,
  previous: PreferenceObject | undefined,
  webSearch: boolean
) {
  return Object.fromEntries(
    Object.entries(value).map(([id, entry]) => {
      if (!isRecord(entry)) return [id, entry]
      const priorEntry = previous?.[id]
      const old = isRecord(priorEntry) ? priorEntry : {}
      const result = { ...entry }
      const apiKeys = entry.apiKeys === undefined ? old.apiKeys : entry.apiKeys
      if (Array.isArray(apiKeys))
        result.apiKeys = apiKeys.flatMap((item, index) => {
          const updated = visit(item, [id, 'apiKeys', String(index)])
          return updated === undefined ? [] : [updated]
        })
      if (webSearch) {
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

export function projectPreferenceForRenderer(key: string, stored: unknown): unknown {
  return mapPreferenceSecrets(key, stored, (value) =>
    typeof value === 'string' && value ? MASKED_VAULT_SECRET : value
  )
}

export function clearPairedCredentials(
  writes: Record<string, unknown>,
  cache: Record<string, unknown>,
  read: (key: string) => unknown,
  clear: (key: string) => void
) {
  const changed = (key: string) => Object.hasOwn(writes, key) && writes[key] !== cache[key]
  const password = 'data.backup.webdav.pass'
  if (
    cache[password] &&
    !isNewCredential(writes[password]) &&
    (changed('data.backup.webdav.host') || changed('data.backup.webdav.user'))
  )
    clear(password)
  const secret = 'data.backup.s3.secret_access_key'
  if (!cache[secret] || isNewCredential(writes[secret])) return
  const id = 'data.backup.s3.access_key_id'
  if (
    changed('data.backup.s3.endpoint') ||
    changed('data.backup.s3.region') ||
    changed('data.backup.s3.bucket') ||
    writes[id] === null ||
    (isNewCredential(writes[id]) && writes[id] !== read(id))
  )
    clear(secret)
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
