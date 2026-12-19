import type { AppEdition } from '@shared/types/appEdition'

const EDITION_DOWNLOAD_URLS = {
  cn: 'https://cherryai.com.cn/download',
  global: 'https://cherryai.com/download'
} as const satisfies Record<AppEdition, string>

export function getEditionDownloadUrl(edition: AppEdition): string {
  return EDITION_DOWNLOAD_URLS[edition]
}
