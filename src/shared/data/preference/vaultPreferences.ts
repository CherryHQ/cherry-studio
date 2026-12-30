import { preferenceSensitivity } from './preferenceSchemas'

type KeysMatching<T> = {
  [K in keyof typeof preferenceSensitivity]: (typeof preferenceSensitivity)[K] extends T ? K : never
}[keyof typeof preferenceSensitivity]

export type SensitivePreferenceScalar = KeysMatching<true>
export type SensitiveStructuredPreference = Exclude<KeysMatching<object>, KeysMatching<Record<string, false>>>

function sensitivity(key: string) {
  return Object.hasOwn(preferenceSensitivity, key) && preferenceSensitivity[key as keyof typeof preferenceSensitivity]
}

export function isSensitivePreference(key: string): boolean {
  const entry = sensitivity(key)
  return entry === true || (typeof entry === 'object' && Object.values(entry).some(Boolean))
}

export function isSensitivePreferenceScalar(key: string) {
  return sensitivity(key) === true
}
