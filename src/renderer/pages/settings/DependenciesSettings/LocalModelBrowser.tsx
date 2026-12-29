import {
  Mic,
  Volume2,
  Boxes,
  ScanText,
  ArrowUpDown,
  ChevronsUpDown,
  Download,
  Heart,
  Check,
  CalendarDays,
  File,
  Cpu,
  ExternalLink,
  Search,
  SlidersHorizontal
} from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'
import * as z from 'zod'

import {
  MenuItem,
  MenuList,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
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
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem
} from '@cherrystudio/ui'
import { resolveProviderIconRef, useIcon } from '@cherrystudio/ui/icons'
import { ModelTag } from '@renderer/components/tags/Model'
import { ipcApi } from '@renderer/ipc'
import { formatFileSize } from '@renderer/utils/file'
import { getModelDisplayCapabilityTags, getModelLogoRef } from '@renderer/utils/model'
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
  const Fallback = { asr: Mic, tts: Volume2, embedding: Boxes, ocr: ScanText, llm: Cpu }[model.task]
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
      className="min-w-0 text-sm wrap-anywhere [&_h1]:mt-1! [&_h1]:text-lg! [&_h2]:text-base! [&_p:empty]:hidden [&_p]:whitespace-normal! [&_img]:max-w-full [&_[data-streamdown=link]>[data-streamdown=image-wrapper]]:my-0.5! [&_[data-streamdown=link]>[data-streamdown=image-wrapper]]:align-middle"
      disallowedElements={['style', 'script', 'iframe', 'form', 'video', 'audio']}>
      {data}
    </Markdown>
  )
}

function Variant({ model, release, showSize = false }: { model: BrowserEntry; release?: Release; showSize?: boolean }) {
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
      {showSize && weightBytes != null && (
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
  actions,
  children
}: {
  model: BrowserEntry
  release?: Release
  variants: BrowserEntry[]
  select: (id: string) => void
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
  const context = release?.contextSize
  const scale = name.match(/\bE?\d+(?:\.\d+)?[BM]\b/i)?.[0]?.toUpperCase()
  const tags = release?.capabilities ? getModelDisplayCapabilityTags(release) : []
  return (
    <article
      id={model.id}
      aria-label={name}
      className="flex min-h-0 min-w-0 flex-col gap-4 [&>header]:shrink-0 [&>section]:shrink-0">
      <header className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 flex-1 basis-52 items-center gap-3">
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
        {actions}
      </header>
      {(locating || repository) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px] tabular-nums">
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
      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {variants.length === 1 ? (
            <div className="flex min-w-0 items-center gap-3">
              <Variant model={model} release={release} />
            </div>
          ) : (
            <h4 className="text-sm font-semibold">{t('settings.dependencies.localModels.plan')}</h4>
          )}
          {children}
        </div>
        {variants.length > 1 && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" className="min-h-11 h-auto w-full justify-start gap-3 px-3 py-2">
                <Variant model={model} release={release} />
                <ChevronsUpDown className="ms-auto shrink-0" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="w-(--radix-dropdown-menu-trigger-width) max-w-(--radix-dropdown-menu-content-available-width)">
              {variants.map((v) => (
                <DropdownMenuItem key={v.id} onSelect={() => select(v.id)} className="gap-3 py-2.5">
                  <Variant model={v} showSize release={v.id === model.id ? release : releaseFor(v)} />
                  <Check className={v.id === model.id ? '' : 'invisible'} />
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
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
            className="h-72 @2xl:h-full"
            viewportProps={{ className: 'overscroll-contain [overflow-anchor:none]' }}
            contentProps={{ className: 'pe-3' }}>
            <ModelIntroduction url={readme} summary={summary} pending={locating} />
          </ScrollArea>
        </TabsContent>
        <TabsContent value="files" className="min-h-0 data-[state=active]:flex flex-col gap-2">
          <ScrollArea
            className="max-h-72 @2xl:max-h-none @2xl:flex-1"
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

export function LocalModelBrowser<T extends BrowserEntry>({
  models,
  statuses,
  local,
  largestFirst,
  searching,
  loaded,
  selected,
  select,
  query,
  setQuery,
  categories,
  category,
  setCategory,
  footer,
  renderDetail
}: {
  models: T[]
  statuses: Record<string, LocalModelStatusSnapshot['status']>
  local: boolean
  largestFirst?: boolean
  searching: boolean
  loaded?: string
  selected?: string
  select: (id: string) => void
  query: string
  setQuery: (query: string) => void
  categories: Exclude<CategoryTab, 'all'>[]
  category: CategoryTab
  setCategory: (category: CategoryTab) => void
  footer: ReactNode
  renderDetail: (model: T, variants: T[]) => ReactNode
}) {
  const { t } = useTranslation()
  const [recommended, setRecommended] = useState(true)
  const [bySize, setBySize] = useState(largestFirst ?? false)
  const groups = useMemo(() => {
    // Storage lists individual variants so each size stays paired with its own removal action.
    const families = Map.groupBy(models, (m) => (largestFirst ? m.id : (m.display?.modelId ?? m.id)))
    const result = Array.from(families.values())
    for (const variants of result) {
      variants.sort(
        (a, b) =>
          Number(b.memory?.fit === 'recommended') - Number(a.memory?.fit === 'recommended') ||
          (a.priority ?? Infinity) - (b.priority ?? Infinity)
      )
    }
    if (bySize)
      result.sort(([a], [b]) =>
        largestFirst
          ? (b.weightBytes ?? -1) - (a.weightBytes ?? -1)
          : (a.weightBytes ?? Infinity) - (b.weightBytes ?? Infinity)
      )
    return result
  }, [models, bySize, largestFirst])
  const preferred = groups.some((group) => group.some((m) => m.memory?.fit === 'recommended'))
    ? 'recommended'
    : 'runnable'
  const picks = groups.filter((group) => group.some((m) => m.memory?.fit === preferred))
  const filtering = !local && !searching && recommended && picks.length > 0
  const visible = filtering ? groups.filter((group) => group[0].task !== 'llm' || picks.includes(group)) : groups
  const variants = visible.find((group) => group.some((m) => m.id === selected)) ?? visible[0]
  const current = variants?.find((m) => m.id === selected) ?? variants?.[0]
  return (
    <div className={models.length ? '@container min-h-0 flex-1 px-4' : '@container px-4'}>
      <div className="grid gap-4 @2xl:h-full @2xl:grid-rows-[minmax(0,1fr)] @2xl:grid-cols-[minmax(14rem,32%)_minmax(0,1fr)] @4xl:gap-7">
        <div className="min-w-0 @2xl:flex @2xl:min-h-0 @2xl:flex-col">
          <div className="mb-2 flex items-center gap-1">
            <InputGroup className="h-8 min-w-0 flex-1">
              <InputGroupAddon>
                <Search aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                value={query}
                placeholder={t('models.search.placeholder')}
                aria-label={t('models.search.placeholder')}
                onChange={(event) => setQuery(event.target.value)}
              />
              <InputGroupAddon align="inline-end" className="text-xs tabular-nums">
                {visible.length}
              </InputGroupAddon>
            </InputGroup>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="sm" aria-label={t('models.filter')}>
                  <SlidersHorizontal />
                  {category === 'all' ? t('common.all') : t(CATEGORY_LABEL_KEYS[category])}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {(['all', ...categories] as const).map((item) => (
                  <DropdownMenuItem inset key={item} onSelect={() => setCategory(item)}>
                    {item === 'all' ? t('common.all') : t(CATEGORY_LABEL_KEYS[item])}
                    {category === item && <Check className="ms-auto" />}
                  </DropdownMenuItem>
                ))}
                {!local && !searching && picks.length > 0 && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuCheckboxItem checked={filtering} onCheckedChange={setRecommended}>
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
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground aria-pressed:text-foreground"
              aria-label={t('files.size')}
              aria-pressed={bySize}
              onClick={() => setBySize(!bySize)}>
              <ArrowUpDown />
            </Button>
          </div>
          <ScrollArea
            className="max-h-48 @2xl:max-h-none @2xl:flex-1"
            viewportProps={{ className: 'overscroll-contain' }}>
            <MenuList role="list" className="pe-2">
              {visible.map((group) => {
                const active = group === variants
                const model = active && current ? current : group[0]
                const installed = group.some((m) => statuses[m.id] === 'ready')
                const size =
                  group.length > 1 && !active
                    ? group.length + ' ' + t('settings.dependencies.localModels.variants')
                    : model.weightBytes != null
                      ? formatFileSize(model.weightBytes)
                      : null
                return (
                  <div role="listitem" key={largestFirst ? model.id : (model.display?.modelId ?? model.id)}>
                    <MenuItem
                      active={active}
                      aria-pressed={active}
                      onClick={() => select(model.id)}
                      icon={<Logo model={model} size={30} />}
                      label={model.name}
                      title={model.name}
                      labelClassName={active ? 'font-semibold' : undefined}
                      description={model.task === 'llm' ? publisher(model) : t(GROUP_TITLE_KEYS[model.task])}
                      descriptionClassName="truncate text-xs"
                      suffix={
                        <>
                          <span className="text-xs text-muted-foreground tabular-nums">{size}</span>
                          {group.some((m) => m.id === loaded) ? (
                            <span
                              className="ms-2 size-2 rounded-full bg-success"
                              aria-label={t('settings.dependencies.localModels.loaded')}
                            />
                          ) : installed ? (
                            <Check className="ms-2 size-4 text-success" />
                          ) : null}
                        </>
                      }
                    />
                  </div>
                )
              })}
            </MenuList>
          </ScrollArea>
          {footer}
        </div>
        {current && renderDetail(current, variants)}
      </div>
    </div>
  )
}
