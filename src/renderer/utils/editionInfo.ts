import type { AppEdition } from '@shared/types/appEdition'

/**
 * Renderer-only identifiers for China vs Global edition guidance.
 *
 * The installed package is unified (same installer identity and update
 * channel); `DesktopRegionService` derives the current runtime region from
 * the system region and Cherry Cloud account. Copy lives in the renderer i18n
 * catalog under `settings.about.edition.*` and `update.edition.*`; this module
 * only carries the comparison row IDs and i18n key builders consumed by the
 * edition surfaces so every surface uses the same terminology.
 */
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
