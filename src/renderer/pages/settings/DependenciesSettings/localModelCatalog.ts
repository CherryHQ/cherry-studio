import { groupBy } from 'es-toolkit/compat'

import type { ModelTask } from '@cherrystudio/provider-registry'
import type { LocalModelStatusSnapshot } from '@shared/data/presets/localModel'
import type { OutputFor } from '@shared/ipc/types'

type ListedModels = OutputFor<'local_model.list'>
export type ListedModel = ListedModels['models'][number]
export const GROUP_TITLE_KEYS = {
  llm: 'settings.dependencies.localModels.group.llm',
  embedding: 'settings.dependencies.localModels.group.embedding',
  ocr: 'settings.dependencies.localModels.group.ocr',
  asr: 'settings.dependencies.localModels.group.asr',
  tts: 'settings.dependencies.localModels.group.tts'
} as const satisfies Record<ModelTask, string>

const SECTION_ORDER = Object.keys(GROUP_TITLE_KEYS) as ModelTask[]

/** The page's tabs: speech recognition and synthesis share one audio tab. */
export const CATEGORY_LABEL_KEYS = {
  llm: 'settings.dependencies.localModels.category.llm',
  embedding: 'settings.dependencies.localModels.category.embedding',
  ocr: 'settings.dependencies.localModels.category.ocr',
  audio: 'settings.dependencies.localModels.category.audio'
} as const
type Category = keyof typeof CATEGORY_LABEL_KEYS
const categoryOf = (task: ModelTask): Category => (task === 'asr' || task === 'tts' ? 'audio' : task)

export type CategoryTab = 'all' | Category
type Statuses = Record<string, LocalModelStatusSnapshot['status']>

export function normalizeSearchText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[-_\s]+/g, ' ')
    .trim()
}

export function resolveLocalizedText(
  value: string | Record<string, string> | undefined,
  language: string,
  fallback?: string
): string | undefined {
  if (typeof value === 'string') return value
  if (!value) return fallback
  const lower = language.toLowerCase()
  const prefix = lower.split(/[-_]/)[0]
  const exact = Object.entries(value).find(([key]) => key.toLowerCase() === lower)?.[1]
  if (exact) return exact
  const prefixed = prefix ? Object.entries(value).find(([key]) => key.toLowerCase().startsWith(prefix))?.[1] : undefined
  return prefixed ?? fallback ?? value['zh-CN'] ?? value['en-US'] ?? Object.values(value)[0]
}

export function rankCatalog<T extends ListedModel>(models: T[], statuses: Statuses) {
  return models
    .filter((model) => model.task === 'llm' || statuses[model.id] !== 'unsupported')
    .sort((a, b) => {
      const aDownloaded = Number(statuses[a.id] === 'ready')
      const bDownloaded = Number(statuses[b.id] === 'ready')
      if (aDownloaded !== bDownloaded) return bDownloaded - aDownloaded
      const aPriority = a.priority ?? Infinity
      const bPriority = b.priority ?? Infinity
      if (aPriority !== bPriority) return aPriority - bPriority
      const fit = Number(b.memory?.fit === 'recommended') - Number(a.memory?.fit === 'recommended')
      if (fit) return fit
      return (a.weightBytes ?? Infinity) - (b.weightBytes ?? Infinity)
    })
}

export function filterCatalog<T extends ListedModel & { search: string; normalizedSearch: string }>(
  available: T[],
  statuses: Statuses,
  tab: CategoryTab,
  query: string,
  showIncompatible: boolean,
  gpuVendor: ListedModels['host']['gpuVendor']
) {
  const isDownloaded = (model: ListedModel) => statuses[model.id] === 'ready'
  // Language models come first: they are what most people open this page for.
  const categories = (Object.keys(CATEGORY_LABEL_KEYS) as Category[]).filter((category) =>
    available.some((model) => categoryOf(model.task) === category)
  )
  const activeTab = tab === 'all' || categories.includes(tab) ? tab : 'all'
  const rawQuery = query.trim().toLowerCase()
  const normalizedQuery = normalizeSearchText(rawQuery)
  // Vendor-tuned builds stay hidden on unmatched hosts unless downloaded or searched explicitly.
  const scoped = rawQuery
    ? available
    : available.filter(
        (model) => model.task !== 'llm' || !model.tunedFor || model.tunedFor === gpuVendor || isDownloaded(model)
      )
  const byCategory = groupBy(scoped, (model) => categoryOf(model.task))
  const inTab = activeTab === 'all' ? scoped : (byCategory[activeTab] ?? [])
  const incompatible = (model: ListedModel) =>
    model.task === 'llm' &&
    !isDownloaded(model) &&
    (statuses[model.id] === 'unsupported' || model.memory?.fit === 'not_recommended')
  const filtered = rawQuery
    ? inTab.filter(
        ({ search, normalizedSearch }) =>
          search.includes(rawQuery) || (normalizedQuery.length > 0 && normalizedSearch.includes(normalizedQuery))
      )
    : inTab
  // Searching is an explicit ask, so it never hides incompatible models.
  const hidesIncompatible = !showIncompatible && !rawQuery
  const visible = hidesIncompatible ? filtered.filter((model) => !incompatible(model)) : filtered
  const hiddenCount = filtered.length - visible.length

  const byTask = activeTab === 'all' ? groupBy(visible, (model) => model.task) : undefined
  const sections =
    activeTab === 'all'
      ? SECTION_ORDER.map((task) => ({
          key: task,
          title: GROUP_TITLE_KEYS[task],
          models: byTask?.[task] ?? []
        }))
      : [{ key: activeTab, title: null, models: visible }]

  return {
    categories,
    activeTab,
    byCategory,
    count: scoped.length,
    sections,
    hiddenCount,
    showReveal: hiddenCount > 0 || (showIncompatible && !normalizedQuery && filtered.some(incompatible)),
    empty: visible.length === 0 && hiddenCount === 0,
    firstDownloaded: available.find(isDownloaded)?.id
  }
}
