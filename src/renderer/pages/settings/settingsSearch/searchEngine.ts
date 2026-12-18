import { caseFold } from 'unicode-case-folding'

import { toPinyinForms } from '@renderer/utils/pinyin'

import type { SettingsSearchResult, SettingsSearchSection } from './types'
import { getSettingDomId } from './types'

export const SETTINGS_SEARCH_QUERY_MAX_BYTES = 2048
export const SETTINGS_SEARCH_MAX_RESULTS = 50

// Four-tier scoring (Orca-style): section title > entry title > description > alias,
// each tier split into exact / prefix / substring. Pinyin hits score at the owning
// tier's substring grade (dl / daili match 代理 as a title substring would).
const TIER = {
  section: { exact: 900, prefix: 850, substring: 800 },
  title: { exact: 700, prefix: 650, substring: 600 },
  description: { exact: 500, prefix: 450, substring: 400 },
  alias: { exact: 300, prefix: 250, substring: 200 }
} as const

type Tier = (typeof TIER)[keyof typeof TIER]
type MatchLevel = keyof Tier
type Translate = (key: string) => string

// W3C String Searching §§2.2.2–2.2.6: fold case and width without erasing
// unrelated compatibility distinctions (for example circled numbers).
const normalizeText = (text: string): string =>
  caseFold(text.replace(/[\uFF00-\uFFEF]+/gu, (widthForms) => widthForms.normalize('NFKC')))
    .replace(/(\p{Unified_Ideograph})[\u{E0100}-\u{E01EF}]/gu, '$1')
    .normalize('NFC')

const diacriticMark = /(?=\p{M})\p{Diacritic}/u
const withoutDiacritics = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/(?=\p{M})\p{Diacritic}/gu, '')
    .normalize('NFC')

function compareLevels(haystack: string, needle: string): MatchLevel | undefined {
  if (haystack === needle) return 'exact'
  if (haystack.startsWith(needle)) return 'prefix'
  if (haystack.includes(needle)) return 'substring'
  return undefined
}

function matchLevel(haystack: string, needle: string): MatchLevel | undefined {
  let normalizedHaystack = normalizeText(haystack)
  const normalizedNeedle = normalizeText(needle)
  if (!normalizedNeedle) return undefined
  // Explicit accents constrain results; omitted accents tolerate marked text.
  if (!diacriticMark.test(normalizedNeedle.normalize('NFD'))) {
    normalizedHaystack = withoutDiacritics(normalizedHaystack)
  }
  const level = compareLevels(normalizedHaystack, normalizedNeedle)
  if (level) return level
  // Whitespace-insensitive pass: CJK/latin spacing is stylistic ("API 网关" ≡ "API网关")
  const hSqueezed = normalizedHaystack.replace(/\s+/g, '')
  const nSqueezed = normalizedNeedle.replace(/\s+/g, '')
  if (!nSqueezed) return undefined
  return compareLevels(hSqueezed, nSqueezed)
}

/** Pinyin match (full or initials) against Chinese text; latin-only text never matches here */
function pinyinMatch(text: string, query: string): boolean {
  const { full, initials } = toPinyinForms(text)
  if (!full) return false
  // Same whitespace folding as matchLevel: "dai li" ≡ "daili"
  const q = normalizeText(query).replace(/\s+/g, '')
  return full.replace(/\s+/g, '').includes(q) || initials.includes(q)
}

function scoreField(text: string, query: string, tier: Tier, allowPinyin: boolean): number {
  const level = matchLevel(text, query)
  if (level) return tier[level]
  if (allowPinyin && pinyinMatch(text, query)) return tier.substring
  return 0
}

// i18next echoes missing keys. Scoring them would match queries like "settings" against key paths.
function resolveText(translate: Translate | undefined, key: string): string | undefined {
  const text = translate?.(key)
  return text === key ? undefined : text
}

interface Candidate {
  score: number
  sectionIndex: number
  /** -1 for the section-level baseline entry so it tie-breaks before its leaves */
  entryIndex: number
  result: SettingsSearchResult
}

export function isQueryTooLarge(query: string): boolean {
  return new TextEncoder().encode(query).length > SETTINGS_SEARCH_QUERY_MAX_BYTES
}

/**
 * Ranks settings sections and leaf entries against a query.
 * Pure function: sections carry the deterministic order (menu order → declaration
 * order) used as the tie-break, so equal scores keep a stable, predictable list.
 * `tEn` optionally resolves the en-US source catalog: hits there score at the
 * alias tier, so users migrating from other platforms find "skill" / "proxy"
 * while the UI shows 技能 / 代理 — cross-language matches always rank below any
 * same-language match.
 */
export function rankEntries(
  query: string,
  sections: readonly SettingsSearchSection[],
  t: Translate,
  tEn?: Translate
): SettingsSearchResult[] {
  const trimmed = query.trim()
  if (!trimmed || isQueryTooLarge(trimmed)) return []

  const candidates: Candidate[] = []
  sections.forEach((section, sectionIndex) => {
    const sectionTitle = t(section.sectionTitleKey)
    const breadcrumb = [sectionTitle]

    const sectionScore = Math.max(
      scoreField(sectionTitle, trimmed, TIER.section, true),
      scoreField(resolveText(tEn, section.sectionTitleKey) ?? '', trimmed, TIER.alias, false)
    )
    if (sectionScore > 0) {
      candidates.push({
        score: sectionScore,
        sectionIndex,
        entryIndex: -1,
        result: { route: section.route, title: sectionTitle, breadcrumb, score: sectionScore }
      })
    }

    section.entries.forEach((entry, entryIndex) => {
      const title = t(entry.titleKey)
      const description = entry.descriptionKey ? t(entry.descriptionKey) : undefined
      const enTitle = resolveText(tEn, entry.titleKey)
      const enDescription = entry.descriptionKey ? resolveText(tEn, entry.descriptionKey) : undefined
      const route = entry.route ?? section.route
      const entryBreadcrumb = [...(entry.groupKey ? [t(entry.groupKey)] : []), ...breadcrumb]

      const score = Math.max(
        scoreField(title, trimmed, TIER.title, true),
        description ? scoreField(description, trimmed, TIER.description, false) : 0,
        scoreField(enTitle ?? '', trimmed, TIER.alias, false),
        scoreField(enDescription ?? '', trimmed, TIER.alias, false),
        ...(entry.aliasKeys?.map((key) =>
          Math.max(
            scoreField(resolveText(t, key) ?? '', trimmed, TIER.alias, true),
            scoreField(resolveText(tEn, key) ?? '', trimmed, TIER.alias, false)
          )
        ) ?? []),
        ...(entry.aliases?.map((alias) => scoreField(alias, trimmed, TIER.alias, true)) ?? [0])
      )
      if (score <= 0) return

      candidates.push({
        score,
        sectionIndex,
        entryIndex,
        result: {
          route,
          panel: entry.panel,
          providerId: entry.providerId,
          focusId: getSettingDomId(route, entry.anchorId),
          title,
          description,
          breadcrumb: entryBreadcrumb,
          score
        }
      })
    })
  })

  return candidates
    .sort((a, b) => b.score - a.score || a.sectionIndex - b.sectionIndex || a.entryIndex - b.entryIndex)
    .slice(0, SETTINGS_SEARCH_MAX_RESULTS)
    .map((c) => c.result)
}
