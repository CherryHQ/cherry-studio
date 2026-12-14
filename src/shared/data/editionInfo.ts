import type { AppEdition } from '../types/appEdition'

/**
 * Single source of truth for China vs Global edition differences and switching
 * impact. Copy lives in the renderer i18n catalog under
 * `settings.about.edition.*` and `update.edition.*`; this module only carries
 * stable identifiers and official URLs so every surface (About, updater,
 * installer guidance, docs) uses the same terminology.
 */
export const EDITION_DOWNLOAD_URLS = {
  cn: 'https://cherryai.com.cn/download',
  global: 'https://cherryai.com/download'
} as const satisfies Record<AppEdition, string>

export const EDITION_WEBSITE_URLS = {
  cn: 'https://cherryai.com.cn',
  global: 'https://cherryai.com'
} as const satisfies Record<AppEdition, string>

export const EDITION_CLOUD_ORIGINS = {
  cn: 'https://cloud.cherryai.com.cn',
  global: 'https://cloud.cherryai.com'
} as const satisfies Record<AppEdition, string>

export const EDITION_PRIVACY_URLS = {
  cn: 'https://cherryai.com.cn/legal/cherrystudio/privacy',
  global: 'https://cherryai.com/legal/cherrystudio/privacy'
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

export function isSameEdition(current: AppEdition, target: AppEdition): boolean {
  return current === target
}

export type EditionSwitchImpact =
  | { readonly kind: 'same' }
  | { readonly kind: 'cross'; readonly from: AppEdition; readonly to: AppEdition }

/**
 * Same-edition updates preserve local data and configuration in place.
 * Cross-edition switches install over the existing app (same installer identity)
 * so local data stays on disk, but edition-scoped services change: providers
 * from the other edition stay stored yet unavailable, mini-app visibility
 * follows the region filter, and Cherry Cloud accounts are region-specific and
 * require signing in again.
 */
export function getEditionSwitchImpact(current: AppEdition, target: AppEdition): EditionSwitchImpact {
  if (current === target) return { kind: 'same' }
  return { kind: 'cross', from: current, to: target }
}
