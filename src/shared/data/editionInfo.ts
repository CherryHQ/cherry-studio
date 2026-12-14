import type { AppEdition } from '../types/appEdition'

/**
 * Shared identifiers for China vs Global edition guidance.
 *
 * The installed package is unified (same installer identity and update
 * channel); `DesktopRegionService` derives the current runtime region from
 * the system region and Cherry Cloud account. Copy lives in the renderer i18n
 * catalog under `settings.about.edition.*` and `update.edition.*`; this
 * module only carries the download URLs, the comparison row IDs, and the i18n
 * key builders actually consumed by `MainWindowService`,
 * `EditionComparisonTable`, About, and the updater dialog so every surface
 * uses the same terminology.
 */
export const EDITION_DOWNLOAD_URLS = {
  cn: 'https://cherryai.com.cn/download',
  global: 'https://cherryai.com/download'
} as const satisfies Record<AppEdition, string>

export type EditionComparisonRowId =
  | 'providers'
  | 'aiNotices'
  | 'miniApps'
  | 'cherryCloud'
  | 'downloadUpdate'
  | 'localData'

export const EDITION_COMPARISON_ROW_IDS: readonly EditionComparisonRowId[] = [
  'providers',
  'aiNotices',
  'miniApps',
  'cherryCloud',
  'downloadUpdate',
  'localData'
]

/** i18n key for the translated edition name. */
export function getEditionLabelKey(edition: AppEdition): string {
  return edition === 'cn' ? 'settings.about.edition.cn' : 'settings.about.edition.global'
}

/** i18n key for one comparison-table row in the given edition column. */
export function getEditionComparisonCellKey(row: EditionComparisonRowId, edition: AppEdition): string {
  return `settings.about.edition.compare.${row}.${edition}`
}

export function getEditionDownloadUrl(edition: AppEdition): string {
  return EDITION_DOWNLOAD_URLS[edition]
}
