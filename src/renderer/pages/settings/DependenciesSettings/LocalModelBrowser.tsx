import {
  Mic,
  Volume2,
  Boxes,
  ScanText,
  ShieldCheck,
  ArrowUpDown,
  ChevronRight,
  ChevronsUpDown,
  Download,
  Heart,
  Check,
  CalendarDays,
  File,
  Cpu,
  Languages,
  ExternalLink,
  SlidersHorizontal,
  UsersRound
} from 'lucide-react'
import { useMemo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'
import * as z from 'zod'

import {
  PageSidePanel,
  DropdownMenuSeparator,
  DropdownMenuCheckboxItem,
  Markdown,
  Badge,
  ScrollArea,
  Button,
  Skeleton,
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
  Tooltip,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem
} from '@cherrystudio/ui'
import { resolveProviderIconRef, useIcon } from '@cherrystudio/ui/icons'
import CollapsibleSearchBar from '@renderer/components/CollapsibleSearchBar'
import { SettingsContentBody, SettingsContentColumn } from '@renderer/components/SettingsPrimitives'
import { ModelTag } from '@renderer/components/tags/Model'
import { ipcApi } from '@renderer/ipc'
import { formatFileSize } from '@renderer/utils/file'
import { getModelDisplayCapabilityTags, getModelLogoRef } from '@renderer/utils/model'
import { cn } from '@renderer/utils/style'
import type { LocalModelStatusSnapshot } from '@shared/data/presets/localModel'

import { CATEGORY_LABEL_KEYS, type CategoryTab, GROUP_TITLE_KEYS, type ListedModel } from './localModelCatalog'

type BrowserEntry = ListedModel & { name: string; summary?: string }
type Release = NonNullable<NonNullable<ListedModel['versions']>['available']>
const releaseFor = ({ versions }: BrowserEntry) => versions?.installed ?? versions?.pending ?? versions?.available
const publisher = ({ display }: BrowserEntry) =>
  display?.repository?.split('/')[0] ?? display?.repoLinks?.[0]?.split('/')[0] ?? display?.vendor

function Logo({ model, size }: { model: BrowserEntry; size: number }) {
  const logo = model.display?.logo
  const Icon = useIcon((logo && resolveProviderIconRef(logo)) || getModelLogoRef(model))
  const Fallback = {
    asr: Mic,
    tts: Volume2,
    embedding: Boxes,
    ocr: ScanText,
    redaction: ShieldCheck,
    translation: Languages,
    diarization: UsersRound,
    llm: Cpu
  }[model.task]
  return Icon ? (
    <Icon.Avatar size={size} className="shrink-0 rounded-xl" />
  ) : (
    <span
      style={{ width: size, height: size }}
      className="grid shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
      <Fallback size={16} />
    </span>
  )
}

function formatLabel(model: BrowserEntry) {
  const format = model.display?.format
  return format === 'safetensors' ? 'Safetensors' : format?.toUpperCase()
}

function Updated({ value }: { value: string }) {
  const { t, i18n } = useTranslation()
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  const days = Math.max(0, Math.floor((Date.now() - date.getTime()) / 86400000))
  const relative = new Intl.RelativeTimeFormat(i18n?.language, { numeric: days === 0 ? 'auto' : 'always' }).format(
    -days,
    'day'
  )
  return (
    <time dateTime={value} title={date.toLocaleString(i18n?.language)} className="inline-flex items-center gap-1">
      <CalendarDays size={14} aria-label={t('chat.list.sort.last_updated')} />
      {relative}
    </time>
  )
}

const repositoryInfo = z.object({
  lastModified: z.string().optional(),
  downloads: z.number().optional(),
  likes: z.number().optional(),
  cardData: z.object({ license: z.string().optional().catch(undefined) }).nullish()
})
const modelScopeInfo = z.object({
  Data: z.object({
    Downloads: z.number().nullish(),
    Stars: z.number().nullish(),
    LastUpdatedTime: z.number().nullish(),
    License: z.string().nullish()
  })
})
const repositoryOptions = {
  revalidateOnFocus: false,
  revalidateOnReconnect: false,
  shouldRetryOnError: false,
  dedupingInterval: 300000
}
async function requestPublic(url: string) {
  const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(10000) })
  if (!response.ok) throw new Error(response.statusText)
  return response
}
async function loadRepository(url: string) {
  const json = await (await requestPublic(url)).json()
  if (!url.startsWith('https://www.modelscope.cn/')) return repositoryInfo.parse(json)
  const { Data } = modelScopeInfo.parse(json)
  return {
    downloads: Data.Downloads,
    likes: Data.Stars,
    lastModified: Data.LastUpdatedTime ? new Date(Data.LastUpdatedTime * 1000).toISOString() : undefined,
    cardData: { license: Data.License }
  }
}

async function loadReadme(url: string) {
  const text = await (await requestPublic(url)).text()
  return text.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '').trim()
}

function ModelIntroduction({ url, summary, pending }: { url?: string; summary?: string; pending: boolean }) {
  const { t } = useTranslation()
  const { data, isLoading } = useSWR(url ?? null, loadReadme, repositoryOptions)
  if (pending || isLoading)
    return (
      <div aria-busy="true" className="space-y-3">
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-5/6" />
      </div>
    )
  if (!data || !url)
    return <p className="text-sm text-muted-foreground">{summary || t('library.skill_detail.no_description')}</p>
  return (
    <Markdown
      id="local-model-readme"
      className="min-w-0 text-sm wrap-anywhere [&_[data-streamdown=link]>[data-streamdown=image-wrapper]]:my-0.5! [&_[data-streamdown=link]>[data-streamdown=image-wrapper]]:align-middle [&_h1]:mt-1! [&_h1]:text-lg! [&_h2]:text-base! [&_img]:max-w-full [&_p]:whitespace-normal! [&_p:empty]:hidden"
      disallowedElements={['style', 'script', 'iframe', 'form', 'video', 'audio']}>
      {data}
    </Markdown>
  )
}

function Variant({ model, release }: { model: BrowserEntry; release?: Release }) {
  const { display, weightBytes } = model
  const engine = release?.engine ?? display?.engine
  return (
    <>
      {display?.quant && <span className="text-sm font-medium">{display.quant.replace(/^MLX /, '')}</span>}
      {engine && (
        <span className="flex min-w-0 items-center gap-1.5 text-sm font-normal text-foreground">
          <Cpu size={14} className="shrink-0" />
          <span className="truncate">{engine === 'mlx' ? 'MLX' : engine}</span>
        </span>
      )}
      {display?.adaptedBy && <span className="truncate text-xs">{display.adaptedBy}</span>}
      {weightBytes != null && (
        <span className="ms-auto shrink-0 text-xs tabular-nums">{formatFileSize(weightBytes)}</span>
      )}
    </>
  )
}

export function LocalModelDetail({
  model,
  release,
  variants,
  select,
  more,
  actions,
  children
}: {
  model: BrowserEntry
  release?: Release
  variants: BrowserEntry[]
  select: (id: string) => void
  more: ReactNode
  actions: ReactNode
  children: ReactNode
}) {
  const { t } = useTranslation()
  const { display, name, summary } = model
  const { files = [], license, vendor } = display ?? {}
  const { data: country, isLoading: locating } = useSWR(
    display?.repository || display?.modelScope ? 'system.get_ip_country' : null,
    () => ipcApi.request('system.get_ip_country'),
    repositoryOptions
  )
  const china = country?.toUpperCase() === 'CN'
  const repository = locating ? undefined : china ? display?.modelScope?.repo : display?.repository
  const revision = china ? display?.modelScope?.revision : display?.revision
  const home = china ? 'https://www.modelscope.cn/models/' : 'https://huggingface.co/'
  const api = china ? 'https://www.modelscope.cn/api/v1/models/' : 'https://huggingface.co/api/models/'
  const readme =
    repository && revision ? home + repository + (china ? '/resolve/' : '/raw/') + revision + '/README.md' : undefined
  const { data, error, isLoading, mutate } = useSWR(
    repository ? api + repository : null,
    loadRepository,
    repositoryOptions
  )
  const total = files.reduce((sum, file) => sum + file.sizeBytes, 0)
  const context =
    release === releaseFor(model) ? (model.memory?.contextSize ?? release?.contextSize) : release?.contextSize
  const scale = name.match(/\bE?\d+(?:\.\d+)?[BM]\b/i)?.[0]?.toUpperCase()
  const tags = release?.capabilities ? getModelDisplayCapabilityTags(release) : []
  return (
    <article
      id={model.id}
      aria-label={name}
      className="flex h-full min-h-0 min-w-0 flex-col gap-4 [&>header]:shrink-0 [&>section]:shrink-0">
      <header className="@container flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <Logo model={model} size={44} />
          <div className="min-w-0 space-y-1">
            <h3 className="text-lg leading-tight font-semibold wrap-anywhere">{name}</h3>
            <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
              {repository ? (
                <a
                  href={home + repository + (revision ? '/blob/' + revision + '/README.md' : '')}
                  title={repository}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex max-w-full items-center gap-1.5 hover:text-foreground">
                  <span className="truncate">{repository.split('/')[0]}</span>
                  <ExternalLink size={13} />
                </a>
              ) : (
                <span title={vendor}>{publisher(model) ?? t(GROUP_TITLE_KEYS[model.task])}</span>
              )}
              {license ?? data?.cardData?.license}
            </div>
          </div>
        </div>
        {(locating || repository) && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground tabular-nums @max-lg:order-last @max-lg:basis-full">
            {(isLoading || locating) && (
              <>
                <Skeleton className="h-4 w-20" />
                <Skeleton className="h-4 w-12" />
                <Skeleton className="h-4 w-16" />
              </>
            )}
            {error && (
              <Button variant="ghost" size="sm" onClick={() => void mutate()}>
                {china ? 'ModelScope' : 'Hugging Face'} {t('common.retry')}
              </Button>
            )}
            {data?.downloads != null && (
              <span
                className="inline-flex items-center gap-1"
                title={
                  china ? t('marketplace.downloads') : t('settings.usage.window.30d') + ' ' + t('marketplace.downloads')
                }>
                <Download size={14} />
                {data.downloads.toLocaleString()}
              </span>
            )}
            {data?.likes != null && (
              <span className="inline-flex items-center gap-1">
                <Heart size={14} aria-label={t('settings.dependencies.localModels.likes')} />
                {data.likes.toLocaleString()}
              </span>
            )}
            {data?.lastModified && <Updated value={data.lastModified} />}
          </div>
        )}
        {more}
      </header>
      {(scale || display?.format || tags.length > 0 || context) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {scale && <Badge variant="secondary">{scale}</Badge>}
          {display?.format && <Badge variant="secondary">{formatLabel(model)}</Badge>}
          {display?.dimensions && <Badge variant="secondary">{display.dimensions}D</Badge>}
          {display?.sampleRate && <Badge variant="secondary">{display.sampleRate / 1000} kHz</Badge>}
          {context && (
            <Badge variant="secondary" title={t('agent.right_pane.info.context')}>
              {context % 1024 === 0 ? context / 1024 + 'K' : context}
            </Badge>
          )}
          {tags.map((tag) => (
            <ModelTag key={tag} tag={tag} size={13} showLabel showTooltip />
          ))}
        </div>
      )}
      <section className="space-y-2.5 rounded-xl border border-border/70 bg-muted/40 p-3 @4xl:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-semibold">{t('settings.dependencies.localModels.plan')}</h4>
          {children}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {variants.length === 1 ? (
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <Variant model={model} release={release} />
            </div>
          ) : (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" className="h-8 min-w-0 flex-1 basis-72 justify-start gap-2 px-3">
                  <Variant model={model} release={release} />
                  <ChevronsUpDown className="shrink-0" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="w-(--radix-dropdown-menu-trigger-width) max-w-(--radix-dropdown-menu-content-available-width)">
                {variants.map((v) => (
                  <DropdownMenuItem key={v.id} onSelect={() => select(v.id)} className="gap-3 py-2.5">
                    <Variant model={v} release={v.id === model.id ? release : releaseFor(v)} />
                    <Check className={v.id === model.id ? '' : 'invisible'} />
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {actions}
        </div>
      </section>
      <Tabs defaultValue="intro" variant="underline" className="min-h-44 flex-1 gap-2">
        <div className="flex items-center justify-between pe-2 has-[[role=tab]:first-child[data-state=active]]:[&>span]:hidden">
          <TabsList>
            <TabsTrigger value="intro">{t('settings.dependencies.localModels.introduction')}</TabsTrigger>
            {files.length > 0 && (
              <TabsTrigger value="files">
                {t('title.files')} <span className="text-muted-foreground tabular-nums">{files.length}</span>
              </TabsTrigger>
            )}
          </TabsList>
          {files.length > 1 && <span className="text-sm font-medium tabular-nums">{formatFileSize(total)}</span>}
        </div>
        <TabsContent value="intro" className="min-h-0">
          <ScrollArea
            className="h-full"
            viewportProps={{ className: 'overscroll-contain [overflow-anchor:none]' }}
            contentProps={{ className: 'pe-3' }}>
            <ModelIntroduction url={readme} summary={summary} pending={locating} />
          </ScrollArea>
        </TabsContent>
        <TabsContent value="files" className="min-h-0 flex-col gap-2 data-[state=active]:flex">
          <ScrollArea
            className="flex-1"
            viewportProps={{ className: 'overscroll-contain' }}
            contentProps={{ className: 'space-y-2 pe-2' }}>
            {files.map((file) => (
              <div key={file.relPath} className="flex items-center gap-2 text-sm leading-5">
                <File size={14} className="shrink-0 text-muted-foreground" />
                <span className="truncate" title={file.relPath}>
                  {file.relPath}
                </span>
                <span className="ms-auto shrink-0 text-muted-foreground tabular-nums">
                  {formatFileSize(file.sizeBytes)}
                </span>
              </div>
            ))}
          </ScrollArea>
        </TabsContent>
      </Tabs>
    </article>
  )
}

const columns =
  'grid grid-cols-[minmax(0,1fr)_minmax(4rem,28%)_1rem] items-center gap-3 px-2 @xl:grid-cols-[minmax(0,2fr)_1fr_1fr_1rem] @2xl:grid-cols-[minmax(0,2fr)_1fr_1fr_1fr_1fr_1rem]'

function modelSize(group: BrowserEntry[]) {
  const bytes = group.flatMap((model) => (model.weightBytes == null ? [] : [model.weightBytes]))
  if (!bytes.length) return '—'
  const min = formatFileSize(Math.min(...bytes))
  const max = formatFileSize(Math.max(...bytes))
  return min === max ? min : `${min} – ${max}`
}

type PreferredFit = 'recommended' | 'runnable'

export function LocalModelToolbar({
  query,
  setQuery,
  categories,
  category,
  setCategory,
  preferred,
  recommended,
  setRecommended,
  bySize,
  setBySize
}: {
  query: string
  setQuery: (query: string) => void
  categories: Exclude<CategoryTab, 'all'>[]
  category: CategoryTab
  setCategory: (category: CategoryTab) => void
  preferred?: PreferredFit
  recommended: boolean
  setRecommended: (value: boolean) => void
  bySize: boolean
  setBySize: (value: boolean) => void
}) {
  const { t } = useTranslation()
  const categoryLabel = category === 'all' ? t('common.all') : t(CATEGORY_LABEL_KEYS[category])
  const sortLabel = `${t('chat.list.sort.title')} · ${t('files.size')}`
  return (
    <>
      <CollapsibleSearchBar
        value={query}
        onSearch={setQuery}
        placeholder={t('models.search.placeholder')}
        label={t('common.search')}
        clearLabel={t('common.clear')}
        variant="settings"
      />
      <DropdownMenu modal={false}>
        <Tooltip title={`${t('models.filter')} · ${categoryLabel}`} asChild>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-8 text-muted-foreground"
              aria-label={t('models.filter')}>
              <SlidersHorizontal />
            </Button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent align="end">
          {(['all', ...categories] as const).map((item) => (
            <DropdownMenuItem inset key={item} onSelect={() => setCategory(item)}>
              {item === 'all' ? t('common.all') : t(CATEGORY_LABEL_KEYS[item])}
              {category === item && <Check className="ms-auto" />}
            </DropdownMenuItem>
          ))}
          {preferred && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem checked={recommended} onCheckedChange={setRecommended}>
                {t(
                  preferred === 'recommended'
                    ? 'settings.dependencies.localModels.fit.recommended'
                    : 'settings.dependencies.localModels.fit.runnable'
                )}
              </DropdownMenuCheckboxItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Tooltip title={sortLabel} asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-8 text-muted-foreground aria-pressed:text-foreground"
          aria-label={sortLabel}
          aria-pressed={bySize}
          onClick={() => setBySize(!bySize)}>
          <ArrowUpDown />
        </Button>
      </Tooltip>
    </>
  )
}

export function LocalModelBrowser<T extends BrowserEntry>({
  models,
  statuses,
  bySize,
  fit,
  loaded,
  selected,
  select,
  renderStatus,
  renderDetail
}: {
  models: T[]
  statuses: Record<string, LocalModelStatusSnapshot['status']>
  bySize: boolean
  fit?: PreferredFit
  loaded?: string
  selected?: string
  select: (id: string | undefined) => void
  renderStatus: (model: T, installed: boolean) => ReactNode
  renderDetail: (model: T, variants: T[]) => ReactNode
}) {
  const { t } = useTranslation()
  const groups = useMemo(() => {
    const families = Map.groupBy(models, (m) => m.display?.modelId ?? m.id)
    const result = Array.from(families.values())
    for (const variants of result) {
      variants.sort(
        (a, b) =>
          Number(b.memory?.fit === 'recommended') - Number(a.memory?.fit === 'recommended') ||
          (a.priority ?? Infinity) - (b.priority ?? Infinity)
      )
    }
    if (bySize) result.sort(([a], [b]) => (a.weightBytes ?? Infinity) - (b.weightBytes ?? Infinity))
    return result
  }, [models, bySize])
  const visible = fit
    ? groups.filter((group) => group[0].task !== 'llm' || group.some((m) => m.memory?.fit === fit))
    : groups
  const variants = visible.find((group) => group.some((model) => model.id === selected))
  const current = variants?.find((model) => model.id === selected)
  return (
    <div className={cn('flex min-h-0 flex-col', models.length > 0 && 'flex-1')}>
      {visible.length > 0 && (
        <>
          <SettingsContentBody className="min-h-0 shrink-0 py-0!" innerClassName="@container px-4">
            <div className={cn(columns, 'border-b border-border/55 py-2 text-xs text-muted-foreground')}>
              <span>{t('common.model')}</span>
              <span className="hidden @2xl:block">{t('settings.dependencies.localModels.machine.runtimes')}</span>
              <span className="hidden @2xl:block">{t('settings.dependencies.localModels.machine.ram')}</span>
              <span className="hidden @xl:block">{t('files.size')}</span>
              <span>{t('agent.session.display.status')}</span>
            </div>
          </SettingsContentBody>
          <SettingsContentColumn
            innerClassName="@container px-4"
            contentProps={{ className: 'pt-0!' }}
            viewportProps={{ className: 'overscroll-contain' }}>
            <ul>
              {visible.map((group) => {
                const downloading = group.find((m) => statuses[m.id] === 'downloading')
                const resident = group.find((m) => m.id === loaded)
                const installed = group.some((m) => statuses[m.id] === 'ready')
                const model = downloading ?? resident ?? group[0]
                const engine = releaseFor(model)?.engine ?? model.display?.engine
                const runtime = engine === 'mlx' ? 'MLX' : engine
                const memory = model.memory?.bytes != null ? formatFileSize(model.memory.bytes) : undefined
                const size = modelSize(group)
                const source = model.task === 'llm' ? publisher(model) : t(GROUP_TITLE_KEYS[model.task])
                return (
                  <li key={model.display?.modelId ?? model.id} className="relative border-b border-border/70 py-1">
                    <button
                      type="button"
                      aria-haspopup="dialog"
                      onClick={() => select(model.id)}
                      className={cn(
                        columns,
                        'w-full cursor-pointer rounded-lg py-2.5 text-start text-sm tabular-nums -outline-offset-3 before:absolute before:inset-0 hover:bg-accent focus-visible:bg-accent'
                      )}>
                      <span className="flex min-w-0 items-center gap-3">
                        <Logo model={model} size={34} />
                        <span className="min-w-0 space-y-0.5">
                          <span className="block font-medium wrap-anywhere">{model.name}</span>
                          <span className="block text-xs wrap-anywhere text-muted-foreground">
                            {[
                              source,
                              group.length > 1 && group.length + ' ' + t('settings.dependencies.localModels.variants')
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                          <span className="block text-xs wrap-anywhere text-muted-foreground @2xl:hidden">
                            {[runtime, memory && t('settings.dependencies.localModels.memoryNeed', { size: memory })]
                              .filter(Boolean)
                              .join(' · ')}
                            <span className="block @xl:hidden">{size}</span>
                          </span>
                        </span>
                      </span>
                      <span className="hidden wrap-anywhere @2xl:block">{runtime ?? '—'}</span>
                      <span className="hidden @2xl:block">{memory ?? '—'}</span>
                      <span className="hidden @xl:block">{size}</span>
                      <span className="flex min-w-0 flex-wrap items-center gap-1 text-xs">
                        {renderStatus(model, installed)}
                      </span>
                      <ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />
                    </button>
                  </li>
                )
              })}
            </ul>
          </SettingsContentColumn>
        </>
      )}
      <PageSidePanel
        open={!!current}
        onClose={() => select(undefined)}
        title={t('common.detail')}
        closeLabel={t('common.close')}
        contentClassName="w-[38rem]">
        {current && variants && renderDetail(current, variants)}
      </PageSidePanel>
    </div>
  )
}
