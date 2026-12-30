import { PluginError } from '@cherrystudio/plugin-sdk'

export function vcsActionErrorMessage(error: unknown, t: (key: string) => string): string {
  const data = error instanceof PluginError ? error.data : error
  if (data && typeof data === 'object' && 'labelKey' in data && typeof data.labelKey === 'string')
    return t(data.labelKey)
  return error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
    ? error.message
    : String(error)
}
