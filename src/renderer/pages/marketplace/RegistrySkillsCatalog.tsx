import { Check, Download, Loader2, Plus } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWRInfinite from 'swr/infinite'

import { EmptyState, Spinner } from '@cherrystudio/ui'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import { useInstalledSkills, useSkillInstall, useSkillSearch } from '@renderer/hooks/useSkills'
import { toast } from '@renderer/services/toast'
import { loadSkillRegistryPage } from '@renderer/utils/skillSearch'
import type { SkillSearchResult } from '@shared/types/skill'
import type { MarketplaceSkill } from '@shared/types/skillMarketplace'
import { parseSkillSourceUrl } from '@shared/utils/skillMarketplace'

import { MarketplaceCard, MarketplaceCardAction, MarketplaceGrid, MarketplaceLoadState } from './MarketplaceComponents'
import { MarketplaceSkillDialog } from './MarketplaceSkillDialog'
import { MarketplaceSkillIcon } from './MarketplaceSkillIcon'

export const SKILL_REGISTRY_SOURCES = ['skills.sh', 'claude-plugins.dev', 'clawhub.ai'] as const
export type SkillRegistrySource = (typeof SKILL_REGISTRY_SOURCES)[number]
const DISPLAY_PAGE_SIZE = 30

export function RegistrySkillsCatalog({
  query,
  active,
  source
}: {
  query: string
  active: boolean
  source: SkillRegistrySource
}) {
  const { t, i18n } = useTranslation()
  const keyword = query.trim()
  const [selected, setSelected] = useState<SkillSearchResult | null>(null)
  const selectedPresence = useExitPresence(selected)
  const displayedSelection = selectedPresence.value
  const trigger = useRef<HTMLButtonElement | null>(null)
  useLayoutEffect(() => () => setSelected(null), [])
  const [visibleCount, setVisibleCount] = useState(DISPLAY_PAGE_SIZE)
  const sentinel = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const { results, searching, error: searchError, search, clear } = useSkillSearch(source)
  const [debouncing, setDebouncing] = useState(false)
  const installed = useInstalledSkills()
  const { install, isInstalling } = useSkillInstall()
  const pending = useRef(new Set<string>())
  const isSearchOnlySource = source === 'clawhub.ai'
  const ranking = useSWRInfinite(
    (page, previous) =>
      active && !keyword && !isSearchOnlySource && (!previous || previous.hasMore)
        ? ['skill.registry', source, page === 0 ? 0 : previous.nextCursor]
        : null,
    ([, registry, cursor]: [string, 'skills.sh' | 'claude-plugins.dev', number]) =>
      loadSkillRegistryPage(registry, cursor),
    { revalidateOnFocus: false, revalidateFirstPage: false, shouldRetryOnError: false }
  )
  const { data, error, isLoading, isValidating, size, setSize, mutate } = ranking
  const ranked = useMemo(() => {
    const unique = new Map<string, SkillSearchResult>()
    for (const page of data ?? [])
      for (const item of page.items) {
        if (!unique.has(item.installSource)) unique.set(item.installSource, item)
      }
    return [...unique.values()]
  }, [data])
  const hasMore = data?.at(-1)?.hasMore ?? false
  const items = keyword ? results : ranked.slice(0, visibleCount)
  const installedSources = useMemo(
    () =>
      new Set(
        installed.skills.flatMap((skill) => {
          const source = skill.sourceUrl ? parseSkillSourceUrl(skill.sourceUrl) : null
          return source ? [source.installSource] : []
        })
      ),
    [installed.skills]
  )

  useEffect(() => {
    clear()
    content.current?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')?.scrollTo?.({ top: 0 })
    setVisibleCount(DISPLAY_PAGE_SIZE)
    if (!active || !keyword) {
      setDebouncing(false)
      return
    }
    setDebouncing(true)
    const timer = setTimeout(() => {
      setDebouncing(false)
      void search(keyword)
    }, 300)
    return () => clearTimeout(timer)
  }, [active, keyword, clear, search])

  useEffect(() => {
    if (!active || keyword || isSearchOnlySource || error || isValidating || !data || data.length < size) return
    if (visibleCount > ranked.length && hasMore) void setSize(size + 1)
  }, [
    active,
    keyword,
    isSearchOnlySource,
    error,
    isValidating,
    data,
    size,
    visibleCount,
    ranked.length,
    hasMore,
    setSize
  ])

  useEffect(() => {
    if (!active || keyword || isSearchOnlySource || error || isLoading || isValidating || !sentinel.current) return
    if (visibleCount > ranked.length || (visibleCount === ranked.length && !hasMore)) return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          observer.disconnect()
          setVisibleCount((count) => count + DISPLAY_PAGE_SIZE)
        }
      },
      { root: content.current?.closest('[data-slot="scroll-area-viewport"]') }
    )
    observer.observe(sentinel.current)
    return () => observer.disconnect()
  }, [active, keyword, isSearchOnlySource, error, isLoading, isValidating, visibleCount, ranked.length, hasMore])

  const add = async (item: SkillSearchResult) => {
    if (pending.current.has(item.installSource)) return
    pending.current.add(item.installSource)
    try {
      const result = await install(item.installSource)
      if (result.skill) {
        toast.success(t('settings.skills.installSuccess', { name: item.name }))
      } else {
        toast.error(result.error || t('settings.skills.installFailed', { name: item.name }))
      }
    } finally {
      pending.current.delete(item.installSource)
    }
  }

  const selectedSource = displayedSelection?.sourceUrl ? parseSkillSourceUrl(displayedSelection.sourceUrl) : null
  const repository =
    selectedSource?.sourceRegistry === source && selectedSource.installSource === displayedSelection?.installSource
      ? 'https://github.com/' +
        selectedSource.installSource
          .slice(selectedSource.installSource.indexOf(':') + 1)
          .split('/')
          .slice(0, 2)
          .join('/')
      : null
  const selectedSkill: MarketplaceSkill | null = displayedSelection
    ? {
        id: displayedSelection.installSource,
        name: { en: displayedSelection.name, zh: null },
        description: { en: displayedSelection.description || '', zh: null },
        domain: '—',
        author: displayedSelection.author || '',
        version: '',
        tags: [],
        githubRepoUrl: repository,
        sourceUrl: displayedSelection.sourceUrl,
        icon: null,
        packageName: null,
        packageSize: null,
        hasPackage: Boolean(repository),
        downloadUrl: null,
        downloads: displayedSelection.downloads,
        releaseDate: '',
        members: [{ path: '', name: displayedSelection.name }],
        membersKnown: true,
        isCollection: false
      }
    : null
  const selectedInstalled = displayedSelection ? installedSources.has(displayedSelection.installSource) : false
  const selectedBusy = displayedSelection ? isInstalling(displayedSelection.installSource) : false

  return (
    <div ref={content}>
      {isSearchOnlySource && !keyword ? (
        <EmptyState
          compact
          title={t('library.skill_marketplace.empty_title')}
          description={t('library.skill_marketplace.empty_description')}
          className="py-12"
        />
      ) : (
        <MarketplaceLoadState
          loading={keyword ? searching || debouncing : isLoading}
          error={keyword ? searchError : error}
          empty={!items.length}
          retry={() => (keyword ? search(keyword) : mutate())}
        />
      )}
      <MarketplaceGrid
        items={items.map((item) => ({ ...item, id: item.installSource }))}
        renderItem={(item) => {
          const added = installedSources.has(item.installSource)
          const busy = isInstalling(item.installSource)
          const supported = parseSkillSourceUrl(item.sourceUrl ?? '')?.installSource === item.installSource
          return (
            <MarketplaceCard
              name={item.name}
              description={item.description || item.slug.slice(0, item.slug.lastIndexOf('/'))}
              icon={<MarketplaceSkillIcon skill={{ icon: null, sourceUrl: item.sourceUrl }} />}
              onOpen={(event) => {
                trigger.current = event.currentTarget
                setSelected(item)
              }}
              action={
                <MarketplaceCardAction
                  title={t(added ? 'marketplace.added' : 'settings.skills.install')}
                  aria-label={t(added ? 'marketplace.added' : 'settings.skills.install') + ': ' + item.name}
                  aria-busy={busy}
                  disabled={added || busy || !supported || installed.loading || Boolean(installed.error)}
                  onClick={() => void add(item)}>
                  {busy ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : added ? (
                    <Check className="size-4" />
                  ) : (
                    <Plus className="size-4" />
                  )}
                </MarketplaceCardAction>
              }>
              <span className="mt-1 flex items-center gap-1 text-xs font-normal text-foreground-tertiary">
                <Download className="size-3" />
                {item.downloads.toLocaleString(i18n.language)}
              </span>
            </MarketplaceCard>
          )
        }}
      />
      {!keyword && (visibleCount < ranked.length || hasMore) ? <div ref={sentinel} className="h-8" /> : null}
      {!keyword && isValidating && !isLoading ? <Spinner text={t('common.loading')} /> : null}
      <MarketplaceSkillDialog
        skill={selectedSkill}
        fetchDetail={false}
        curated={false}
        open={Boolean(selected) && active}
        onOpenChange={(open) => {
          if (!open) setSelected(null)
        }}
        onReturnFocus={() => trigger.current?.focus()}
        installedCount={selectedInstalled ? 1 : 0}
        installing={selectedBusy}
        installedLoading={installed.loading || Boolean(installed.error)}
        failures={[]}
        onInstall={() => {
          if (selected) void add(selected)
        }}
      />
    </div>
  )
}
