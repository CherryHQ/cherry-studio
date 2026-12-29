import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

export function gitActionErrorMessage(error: unknown, t?: (key: string) => string): string {
  if (t && error instanceof PluginError && error.code === PluginErrorCode.INVALID_ARGUMENT) {
    const { data } = error
    if (data && typeof data === 'object' && 'reason' in data && data.reason === 'local_publish_target') {
      return t('changes.push.local_target')
    }
  }
  return error instanceof Error ? error.message : String(error)
}
