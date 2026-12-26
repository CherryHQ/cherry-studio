const sensitivePreferenceScalars = new Set([
  'data.backup.webdav.pass',
  'data.backup.s3.access_key_id',
  'data.backup.s3.secret_access_key',
  'data.backup.nutstore.token',
  'data.integration.notion.api_key',
  'data.integration.yuque.token',
  'data.integration.joplin.token',
  'data.integration.siyuan.token',
  'feature.api_gateway.api_key'
])

export function isSensitivePreference(key: string): boolean {
  return (
    sensitivePreferenceScalars.has(key) ||
    key === 'chat.web_search.provider_overrides' ||
    key === 'feature.file_processing.overrides' ||
    key === 'feature.binary.install_settings'
  )
}

export function isSensitivePreferenceScalar(key: string) {
  return sensitivePreferenceScalars.has(key)
}
