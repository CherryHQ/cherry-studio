import { application } from '@application'
import { hostCapability } from '@cherrystudio/agent-plugin-format/extension'

// The v1 signature covers ui.worker as an entry marker. It grants no host operation.
export function officialHostAccess(keys: readonly string[]) {
  return keys.filter((key) => key !== 'ui.worker')
}

// An installation records consent to the verified package. Host choices can only narrow it.
export function deniedAccess(id: string): string[] {
  const denied = application.get('PreferenceService').get('plugin.official.denied_access')?.[id] ?? []
  if (!Array.isArray(denied) || !denied.every((key) => typeof key === 'string'))
    throw new Error('Invalid plugin access')
  return [...new Set(officialHostAccess(denied))].sort()
}

export function officialAccess(id: string, requested: readonly string[]) {
  const declared = new Set(officialHostAccess(requested))
  const allows = (key: string) => declared.has(key) && !deniedAccess(id).includes(key)
  return {
    allows,
    hook(key: string) {
      if (!hostCapability.safeParse(key).success) return 'allowed' as const
      if (!declared.has(key)) return 'undeclared' as const
      return allows(key) ? ('allowed' as const) : ('denied' as const)
    }
  }
}
