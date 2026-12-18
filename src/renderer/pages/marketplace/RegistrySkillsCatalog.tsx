import { useVirtualizer } from '@tanstack/react-virtual'
import { Check, ChevronRight, Download, Loader2, Plus } from 'lucide-react'
import { memo, type MouseEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'
import useSWRInfinite from 'swr/infinite'

import { EmptyState, Skeleton } from '@cherrystudio/ui'
import { useExitPresence } from '@renderer/hooks/useExitPresence'
import { useInstalledSkills, useSkillInstall } from '@renderer/hooks/useSkills'
import { toast } from '@renderer/services/toast'
import { loadSkillRegistryPage, searchSkills } from '@renderer/utils/skillSearch'
import type { SkillSearchResult } from '@shared/types/skill'
import type { MarketplaceSkill } from '@shared/types/skillMarketplace'
import { isSkillsShPart, parseSkillSourceUrl } from '@shared/utils/skillMarketplace'

import { MarketplaceCard, MarketplaceCardAction, MarketplaceGrid, MarketplaceLoadState } from './MarketplaceComponents'
import { MarketplaceSkillDialog } from './MarketplaceSkillDialog'
import { MarketplaceSkillIcon } from './MarketplaceSkillIcon'
import { RepositorySkillsDialog, type RepositoryGroup, type DisplayRegistryItem } from './RepositorySkillsDialog'

export const SKILL_REGISTRY_SOURCES = ['skills.sh', 'claude-plugins.dev', 'clawhub.ai'] as const
export type SkillRegistrySource = (typeof SKILL_REGISTRY_SOURCES)[number]
const DISPLAY_PAGE_SIZE = 30

type Entry = DisplayRegistryItem | RepositoryGroup

function catalogEntries(items: SkillSearchResult[]): Entry[] {
  const entries: Entry[] = []
  const groups = new Map<string, RepositoryGroup>()
  const seen = new Set<string>()
  for (const item of items) {
    const parsed = parseSkillSourceUrl(item.sourceUrl ?? '')
    const supported = parsed?.installSource === item.installSource
    const display = { ...item, id: item.installSource, supported }
    if (item.sourceRegistry !== 'skills.sh') {
      if (!seen.has(item.installSource)) entries.push(display)
      seen.add(item.installSource)
      continue
    }
    if (!supported) continue
    const [owner, repo, name] = item.installSource.slice('skills.sh:'.length).split('/')
    if (!isSkillsShPart(name)) continue
    const repository = owner + '/' + repo
    const key = repository.toLowerCase()
    const id = key + '/' + name
    if (seen.has(id)) continue
    seen.add(id)
    let group = groups.get(key)
    if (!group) {
      group = { id: key, repository, members: [] }
      groups.set(key, group)
      entries.push(group)
    }
    group.members.push(display)
  }
  return entries.map((entry) => ('members' in entry && entry.members.length === 1 ? entry.members[0] : entry))
}

function RegistrySkeleton({ count }: { count: number }) {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      aria-label={t('common.loading')}
      className="grid grid-cols-1 gap-x-4 gap-y-2 @[720px]:grid-cols-2">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex h-21 items-center gap-3 rounded-xl border border-border-subtle px-3">
          <Skeleton className="size-10 rounded-xl" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-3 w-2/5" />
            <Skeleton className="h-2.5 w-3/5" />
            <Skeleton className="h-2.5 w-1/4" />
          </div>
        </div>
      ))}
    </div>
  )
}

const RegistrySkillCard = memo(function RegistrySkillCard({
  item,
  added,
  busy,
  installedUnavailable,
  language,
  installLabel,
  addedLabel,
  onOpen,
  onAdd
}: {
  item: DisplayRegistryItem
  added: boolean
  busy: boolean
  installedUnavailable: boolean
  language: string
  installLabel: string
  addedLabel: string
  onOpen: (item: DisplayRegistryItem, event: MouseEvent<HTMLButtonElement>) => void
  onAdd: (item: DisplayRegistryItem) => void
}) {
  const actionLabel = added ? addedLabel : installLabel
  return (
    <MarketplaceCard
      name={item.name}
      description={item.description || item.slug.slice(0, item.slug.lastIndexOf('/'))}
      icon={<MarketplaceSkillIcon skill={{ icon: null, sourceUrl: item.sourceUrl }} />}
      onOpen={(event) => onOpen(item, event)}
      action={
        <MarketplaceCardAction
          title={actionLabel}
          aria-label={actionLabel + ': ' + item.name}
          aria-busy={busy}
          disabled={added || busy || !item.supported || installedUnavailable}
          onClick={() => onAdd(item)}>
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
        {item.downloads.toLocaleString(language)}
      </span>
    </MarketplaceCard>
  )
})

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
  const [viewport, setViewport] = useState<HTMLElement | null>(null)
  const [viewportSize, setViewportSize] = useState({ height: 0, columns: 1 })
  const [opened, setOpened] = useState<RepositoryGroup | null>(null)
  const groupPresence = useExitPresence(opened)
  const [debounced, setDebounced] = useState('')
  const search = useSWR(
    active && keyword && debounced === keyword ? (['skill.registry.search', source, keyword] as const) : null,
    ([, registry, term]) => searchSkills(term, registry),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )
  const installed = useInstalledSkills()
  const { install, installRepository, isInstalling } = useSkillInstall()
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
  const ranked = useMemo(() => catalogEntries(data?.flatMap((page) => page.items) ?? []), [data])
  const hasMore = data?.at(-1)?.hasMore ?? false
  const displayItems = useMemo(
    () => (keyword ? catalogEntries(search.data ?? []) : ranked.slice(0, visibleCount)),
    [keyword, search.data, ranked, visibleCount]
  )
  const loading = keyword
    ? debounced !== keyword || search.isLoading
    : isLoading || (hasMore && !error && !ranked.length)
  const installedSources = useMemo(
    () =>
      new Set(
        installed.skills.flatMap((skill) => {
          const parsed = skill.sourceUrl ? parseSkillSourceUrl(skill.sourceUrl) : null
          return parsed ? [parsed.installSource] : []
        })
      ),
    [installed.skills]
  )

  useEffect(() => {
    const el = content.current?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null
    setViewport(el)
    if (!el) return
    const updateSize = (width: number, height: number) => {
      const nextColumns = width >= 720 ? 2 : 1
      setViewportSize((prev) =>
        prev.height === height && prev.columns === nextColumns ? prev : { height, columns: nextColumns }
      )
    }
    updateSize(el.clientWidth, el.clientHeight)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      updateSize(entry.contentRect.width, entry.contentRect.height)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    content.current?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')?.scrollTo?.({ top: 0 })
    setVisibleCount(DISPLAY_PAGE_SIZE)
    if (!active || !keyword) {
      setDebounced('')
      return
    }
    const timer = setTimeout(() => setDebounced(keyword), 300)
    return () => clearTimeout(timer)
  }, [active, keyword])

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

  const add = useCallback(
    async (item: SkillSearchResult) => {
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
    },
    [install, t]
  )

  const handleOpen = useCallback((item: DisplayRegistryItem, event: MouseEvent<HTMLButtonElement>) => {
    trigger.current = event.currentTarget
    setSelected(item)
  }, [])
  const handleAdd = useCallback(
    (item: DisplayRegistryItem) => {
      void add(item)
    },
    [add]
  )

  const installedUnavailable = installed.loading || Boolean(installed.error)
  const installLabel = t('settings.skills.install')
  const addedLabel = t('marketplace.added')

  const renderRegistryItem = useCallback(
    (item: Entry) =>
      'members' in item ? (
        <MarketplaceCard
          name={item.repository}
          description={
            <span className="block truncate">
              {item.members
                .slice(0, 3)
                .map((m) => m.name)
                .join(' · ')}
            </span>
          }
          icon={<MarketplaceSkillIcon skill={{ icon: null, sourceUrl: item.members[0].sourceUrl }} />}
          action={<ChevronRight aria-hidden className="mr-1 size-4 text-muted-foreground" />}
          onOpen={(event) => {
            trigger.current = event.currentTarget
            setOpened(item)
          }}>
          <span className="mt-1 flex items-center gap-1 text-xs font-normal text-foreground-tertiary">
            {t('marketplace.included_skills', { total: item.members.length })} · <Download className="size-3" />
            {item.members.reduce((total, m) => total + m.downloads, 0).toLocaleString(i18n.language)}
          </span>
        </MarketplaceCard>
      ) : (
        <RegistrySkillCard
          item={item}
          added={installedSources.has(item.installSource)}
          busy={isInstalling(item.installSource)}
          installedUnavailable={installedUnavailable}
          language={i18n.language}
          installLabel={installLabel}
          addedLabel={addedLabel}
          onOpen={handleOpen}
          onAdd={handleAdd}
        />
      ),
    [
      t,
      addedLabel,
      handleAdd,
      handleOpen,
      i18n.language,
      installLabel,
      installedSources,
      installedUnavailable,
      isInstalling
    ]
  )

  const isVirtualized = viewportSize.height > 0
  const columns = viewportSize.columns
  const rows = useVirtualizer({
    count: isVirtualized ? Math.ceil(displayItems.length / columns) : 0,
    getScrollElement: () => viewport,
    estimateSize: () => 88,
    getItemKey: (index) => displayItems[index * columns].id,
    overscan: 5,
    gap: 8,
    enabled: isVirtualized
  })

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
    <div ref={content} className="@container">
      {isSearchOnlySource && !keyword ? (
        <EmptyState
          compact
          title={t('library.skill_marketplace.empty_title')}
          description={t('library.skill_marketplace.empty_description')}
          className="py-12"
        />
      ) : loading && !displayItems.length ? (
        <RegistrySkeleton count={16} />
      ) : (
        <MarketplaceLoadState
          error={keyword ? search.error : error}
          empty={!displayItems.length}
          retry={() => (keyword ? search.mutate() : mutate())}
        />
      )}
      {isVirtualized ? (
        <div style={{ height: rows.getTotalSize(), position: 'relative' }}>
          {rows.getVirtualItems().map((row) => (
            <div
              key={row.key}
              ref={rows.measureElement}
              data-index={row.index}
              className="absolute top-0 left-0 grid w-full gap-4"
              style={{
                transform: 'translateY(' + row.start + 'px)',
                gridTemplateColumns: 'repeat(' + columns + ', minmax(0, 1fr))'
              }}>
              {displayItems.slice(row.index * columns, (row.index + 1) * columns).map((item) => (
                <div key={item.id} className="min-w-0">
                  {renderRegistryItem(item)}
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <MarketplaceGrid items={displayItems} renderItem={renderRegistryItem} />
      )}
      {!keyword && (visibleCount < ranked.length || hasMore) ? <div ref={sentinel} className="h-8" /> : null}
      {!keyword && isValidating && !loading && visibleCount > ranked.length ? <RegistrySkeleton count={2} /> : null}
      {groupPresence.value && (
        <RepositorySkillsDialog
          key={groupPresence.value.id}
          open={Boolean(opened) && active}
          group={groupPresence.value}
          onReturnFocus={() => trigger.current?.focus()}
          installed={installedSources}
          unavailable={installedUnavailable}
          installRepository={installRepository}
          isInstalling={isInstalling}
          onClose={() => setOpened(null)}
        />
      )}
      <MarketplaceSkillDialog
        skill={selectedSkill}
        fetchDetail={false}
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
