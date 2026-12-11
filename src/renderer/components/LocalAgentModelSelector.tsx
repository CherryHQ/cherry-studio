import { LockKeyhole, Settings2 } from 'lucide-react'
import {
  type ReactElement,
  type ReactNode,
  startTransition,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { PortalContainerProvider, Tooltip } from '@cherrystudio/ui'
import { resolveProviderIconRef, useIcon } from '@cherrystudio/ui/icons'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import { groupLocalAgentModels } from '@renderer/components/localAgent/groupLocalAgentModels'
import { LocalAgentModelAvatar } from '@renderer/components/localAgent/LocalAgentModelAvatar'
import {
  MODEL_SELECTOR_CONTENT_HEIGHT,
  MODEL_SELECTOR_WITH_FOOTER_HEIGHT,
  MODEL_SELECTOR_GROUPED_WIDTH,
  MODEL_SELECTOR_TAGS,
  MODEL_SELECTOR_WIDTH,
  ModelSelectorFilterTags,
  ModelSelectorFilterToggleButton,
  ModelSelectorGroupRail,
  type ModelSelectorGroupRailItem,
  ModelSelectorRow,
  type ModelSelectorTag,
  useModelListKeyboardNav
} from '@renderer/components/ModelSelector'
import { ProviderAvatarPrimitive } from '@renderer/components/ProviderAvatar'
import { SelectorShell } from '@renderer/components/SelectorShell'
import { ModelTag } from '@renderer/components/tags/Model'
import { DynamicVirtualList, type DynamicVirtualListRef } from '@renderer/components/VirtualList'
import type {
  LocalAgentModelOption,
  LocalAgentModelSourceRestrictions
} from '@renderer/hooks/agent/useLocalAgentModelSelection'
import { classifyLocalAgentError } from '@renderer/utils/agent/localAgentError'
import { cn } from '@renderer/utils/style'

type ModelOption = { key: string; model?: LocalAgentModelOption; label: string; restriction?: string }
type ModelSelectorListRow = { type: 'group'; key: string; label: string } | ({ type: 'option' } & ModelOption)

const GROUP_HEADER_HEIGHT = 28

function LocalAgentGroupAvatar({
  groupKey,
  label,
  presetId,
  providerId
}: {
  groupKey: string
  label: string
  presetId?: string
  providerId?: string
}) {
  const resolvedProviderId = providerId ?? (groupKey.startsWith('provider:') ? groupKey.slice('provider:'.length) : '')
  const systemIconRef = resolveProviderIconRef(resolvedProviderId)
  const systemIcon = useIcon(systemIconRef)

  if (groupKey === 'native') {
    return <LocalAgentIcon presetId={presetId} size={20} className="shrink-0" />
  }

  return (
    <ProviderAvatarPrimitive
      providerId={resolvedProviderId}
      providerName={label || resolvedProviderId || 'P'}
      logo={systemIconRef ? systemIcon : undefined}
      size={20}
      className="shrink-0"
      displayContext="sidebar"
    />
  )
}

interface LocalAgentModelSelectorProps {
  trigger: ReactElement
  models: LocalAgentModelOption[]
  presetId?: string
  sourceRestrictions?: LocalAgentModelSourceRestrictions
  followCliLabel?: string
  value?: string
  disabled?: boolean
  loading?: boolean
  loaded?: boolean
  error?: string
  onOpenSettings?: () => void
  footer?: ReactNode
  footerContent?: ReactNode
  side?: 'top' | 'bottom'
  align?: 'start' | 'center' | 'end'
  onLoad: () => void | Promise<void>
  onSelect: (value?: string) => Promise<boolean>
}

export function LocalAgentModelSelector({
  trigger,
  models,
  presetId,
  sourceRestrictions,
  followCliLabel,
  value,
  disabled,
  loading,
  loaded,
  error,
  onOpenSettings,
  footer,
  footerContent,
  side = 'bottom',
  align = 'start',
  onLoad,
  onSelect
}: LocalAgentModelSelectorProps) {
  const { t } = useTranslation()
  const classifiedError = error ? classifyLocalAgentError(error) : undefined
  const regionRestricted = classifiedError?.kind === 'region'
  const authenticationRequired = regionRestricted || classifiedError?.kind === 'authentication'
  const [open, setOpen] = useState(false)
  const [searchText, setSearchText] = useState('')
  const [selectedGroupKey, setSelectedGroupKey] = useState<string | null>(null)
  const [isFilterExpanded, setIsFilterExpanded] = useState(false)
  const [focusedKey, setFocusedKey] = useState('')
  const [virtualList, setVirtualList] = useState<DynamicVirtualListRef | null>(null)
  const pointerFocusKey = useRef('')
  const [tagSelection, setTagSelection] = useState<Record<ModelSelectorTag, boolean>>(
    () => Object.fromEntries(MODEL_SELECTOR_TAGS.map((tag) => [tag, false])) as Record<ModelSelectorTag, boolean>
  )
  const listboxId = useId()
  const availableTags = useMemo(
    () => MODEL_SELECTOR_TAGS.filter((tag) => models.some((model) => model.tags?.includes(tag))),
    [models]
  )
  const selectedTags = useMemo(() => availableTags.filter((tag) => tagSelection[tag]), [availableTags, tagSelection])
  const resetFocus = () => {
    pointerFocusKey.current = ''
    setFocusedKey('')
  }
  const toggleTag = (tag: ModelSelectorTag) => {
    setTagSelection((prev) => ({ ...prev, [tag]: !prev[tag] }))
    setSelectedGroupKey(null)
    resetFocus()
  }
  const resetTags = () =>
    setTagSelection(
      Object.fromEntries(MODEL_SELECTOR_TAGS.map((tag) => [tag, false])) as Record<ModelSelectorTag, boolean>
    )
  const groupSections = useMemo(() => {
    if (!open) return []

    const groups = groupLocalAgentModels(models, {
      officialLabel: t('local_agents.model_sources.native'),
      ungroupedLabel: t('models.group.ungrouped'),
      followCliLabel,
      search: searchText,
      value
    })
    const sections: Array<{ key: string; label: string; options: ModelOption[] }> = []

    for (const { key, label, entries } of groups) {
      const visible = selectedTags.length
        ? entries.filter(({ model }) => selectedTags.every((tag) => model?.tags?.includes(tag)))
        : entries
      if (!visible.length) continue
      const options: ModelOption[] = visible.map(({ key: entryKey, label: entryLabel, model }) => ({
        key: entryKey,
        label: entryLabel,
        model,
        restriction: model?.restriction ?? sourceRestrictions?.[model?.source ?? 'native']
      }))
      sections.push({ key, label, options })
    }

    return sections
  }, [followCliLabel, models, open, searchText, selectedTags, sourceRestrictions, t, value])

  const selectedKey = value ? `model:${value}` : 'follow-cli'
  const showGroupSidebar = groupSections.length >= 2
  const isGlobalFilterMode = searchText.trim().length > 0 || selectedTags.length > 0
  const defaultGroupKey = useMemo(() => {
    const selectedSection = groupSections.find((section) => section.options.some((opt) => opt.key === selectedKey))
    return selectedSection?.key ?? groupSections[0]?.key ?? ''
  }, [groupSections, selectedKey])
  const effectiveGroupKey = !showGroupSidebar
    ? ''
    : selectedGroupKey && groupSections.some((section) => section.key === selectedGroupKey)
      ? selectedGroupKey
      : isGlobalFilterMode
        ? ''
        : defaultGroupKey

  const { rows, items, optionIndexes } = useMemo(() => {
    const rows: ModelSelectorListRow[] = []
    const items: ModelOption[] = []
    const optionIndexes = new Map<string, number>()
    if (!open) return { rows, items, optionIndexes }

    const visibleSections = !effectiveGroupKey
      ? groupSections
      : groupSections.filter((section) => section.key === effectiveGroupKey)

    for (const { key, label, options } of visibleSections) {
      rows.push({ type: 'group', key, label })
      for (const item of options) {
        optionIndexes.set(item.key, rows.length)
        rows.push({ ...item, type: 'option' })
        if (!disabled && !item.restriction) items.push(item)
      }
    }
    return { rows, items, optionIndexes }
  }, [disabled, effectiveGroupKey, groupSections, open])
  const activeKey = items.some(({ key }) => key === focusedKey)
    ? focusedKey
    : optionIndexes.has(selectedKey)
      ? selectedKey
      : items[0]?.key
  const activeIndex = activeKey === undefined ? undefined : optionIndexes.get(activeKey)
  const keepMountedIndexes = useMemo(() => (activeIndex === undefined ? [] : [activeIndex]), [activeIndex])
  const getRowKey = useCallback((index: number) => `${rows[index].type}:${rows[index].key}`, [rows])
  const isStickyGroup = useCallback((index: number) => rows[index].type === 'group', [rows])
  const estimateRowSize = useCallback(
    (index: number) => (isStickyGroup(index) ? GROUP_HEADER_HEIGHT : 36),
    [isStickyGroup]
  )
  const optionId = (key: string) => `${listboxId}-${encodeURIComponent(key)}`
  const select = async ({ model, restriction }: ModelOption) => {
    if (disabled || restriction) return
    if (await onSelect(model?.id)) setOpen(false)
  }
  useModelListKeyboardNav({
    open,
    focusedItemKey: activeKey ?? '',
    items,
    onClose: () => setOpen(false),
    onFocusItem: (key) => {
      pointerFocusKey.current = ''
      setFocusedKey(key)
    },
    onSelectItem: (item) => void select(item)
  })
  useLayoutEffect(() => {
    if (open && activeIndex !== undefined && pointerFocusKey.current !== activeKey) {
      virtualList?.scrollToIndex(activeIndex, { align: 'auto' })
    }
  }, [activeIndex, activeKey, open, virtualList])
  return (
    <SelectorShell
      trigger={trigger}
      open={open}
      onOpenChange={(next) => {
        setSearchText('')
        setSelectedGroupKey(null)
        setIsFilterExpanded(false)
        resetFocus()
        resetTags()
        setOpen(next)
        if (next && !loaded && !loading && !disabled) void onLoad()
      }}
      width={showGroupSidebar ? MODEL_SELECTOR_GROUPED_WIDTH : MODEL_SELECTOR_WIDTH}
      contentHeight={footerContent ? MODEL_SELECTOR_WITH_FOOTER_HEIGHT : MODEL_SELECTOR_CONTENT_HEIGHT}
      side={side}
      align={align}
      footerContent={footerContent}
      search={{
        value: searchText,
        onChange: (text) => {
          setSearchText(text)
          setSelectedGroupKey(null)
          resetFocus()
        },
        placeholder: t('models.search.placeholder'),
        ariaControls: rows.length > 0 ? listboxId : undefined,
        activeDescendant: activeKey ? optionId(activeKey) : undefined,
        onKeyDown: (event) => {
          if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Enter'].includes(event.key)) event.preventDefault()
        }
      }}
      searchEnd={
        availableTags.length > 0 ? (
          <ModelSelectorFilterToggleButton
            expanded={isFilterExpanded}
            activeCount={selectedTags.length}
            onToggle={() => setIsFilterExpanded((prev) => !prev)}
          />
        ) : undefined
      }
      filterContent={
        availableTags.length > 0 && isFilterExpanded ? (
          <ModelSelectorFilterTags tags={availableTags} tagSelection={tagSelection} onToggleTag={toggleTag} />
        ) : undefined
      }
      bottomAction={
        onOpenSettings && !showGroupSidebar
          ? {
              icon: <Settings2 className="size-3.5" />,
              label: t('local_agents.title'),
              onClick: () => {
                setOpen(false)
                onOpenSettings()
              }
            }
          : undefined
      }>
      {({ contentElement }) => (
        <PortalContainerProvider container={contentElement ?? null}>
          <div className="flex h-full min-h-0 flex-col">
            {(error || footer || (!footer && !loading && loaded && !models.length)) && (
              <div className="shrink-0 space-y-2 border-b border-border-subtle px-3 py-2 text-xs">
                {error && (
                  <div role="alert" className="flex gap-2">
                    {authenticationRequired && (
                      <LockKeyhole className="text-muted-foreground mt-0.5 size-3.5 shrink-0" />
                    )}
                    <p className={cn('min-w-0 break-words', !authenticationRequired && 'text-destructive')}>
                      {authenticationRequired
                        ? t(regionRestricted ? 'local_agents.auth_region_unavailable' : 'local_agents.sign_in_required')
                        : classifiedError?.message}
                    </p>
                  </div>
                )}
                {!footer && !loading && !error && loaded && !models.length && (
                  <p className="text-muted-foreground">{t('local_agents.models_unavailable')}</p>
                )}
                {footer}
              </div>
            )}
            {rows.length > 0 ? (
              <div className={cn('min-h-0 flex-1', showGroupSidebar && 'flex')}>
                {showGroupSidebar ? (
                  <ModelSelectorGroupRail
                    items={
                      groupSections.map((section) => ({
                        key: section.key,
                        label: section.label,
                        count: section.options.length,
                        testId: `local-agent-model-selector-group-${section.key}`,
                        icon: (
                          <LocalAgentGroupAvatar
                            groupKey={section.key}
                            label={section.label}
                            presetId={presetId}
                            providerId={section.options[0]?.model?.providerId}
                          />
                        )
                      })) satisfies ModelSelectorGroupRailItem[]
                    }
                    activeKey={effectiveGroupKey}
                    onSelect={(key) => {
                      setSelectedGroupKey(key)
                      resetFocus()
                      virtualList?.scrollToIndex(0, { align: 'start' })
                    }}
                    ariaLabel={t('models.detail.provider')}
                    testId="local-agent-model-selector-group-sidebar"
                    className="w-11"
                    portalContainer={contentElement ?? undefined}
                    footer={
                      onOpenSettings ? (
                        <Tooltip
                          placement="left"
                          sideOffset={8}
                          delay={150}
                          portalContainer={contentElement ?? undefined}
                          content={t('local_agents.title')}>
                          <button
                            type="button"
                            aria-label={t('local_agents.title')}
                            data-testid="local-agent-model-selector-open-settings"
                            onClick={() => {
                              setOpen(false)
                              onOpenSettings()
                            }}
                            className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors duration-150 hover:bg-accent/60 hover:text-foreground">
                            <Settings2 className="size-4 shrink-0" aria-hidden="true" />
                          </button>
                        </Tooltip>
                      ) : undefined
                    }
                  />
                ) : null}
                <DynamicVirtualList
                  ref={setVirtualList}
                  list={rows}
                  size="auto"
                  scrollAreaClassName={cn('min-h-0 flex-1', showGroupSidebar && 'min-w-0')}
                  contentProps={{ className: 'py-1' }}
                  role="listbox"
                  scrollerProps={{ id: listboxId, 'aria-label': t('settings.models.list_title') }}
                  estimateSize={estimateRowSize}
                  getItemKey={getRowKey}
                  isSticky={isStickyGroup}
                  keepMountedIndexes={keepMountedIndexes}
                  scrollPaddingStart={GROUP_HEADER_HEIGHT}
                  autoHideScrollbar
                  overscan={6}>
                  {(row) => {
                    if (row.type === 'group') {
                      return (
                        <div className="text-muted-foreground flex h-7 items-center bg-popover px-4 text-[11px]">
                          {row.label}
                        </div>
                      )
                    }
                    const { key, model, label, restriction } = row
                    const selected = model ? value === model.id : !value
                    const details = [model?.description, restriction].filter(Boolean).join(' · ') || undefined
                    const rowTags =
                      model?.tags ?? (model && /free/i.test(`${model.id} ${model.name}`) ? (['free'] as const) : [])
                    return (
                      <div
                        className="px-1 py-0.5"
                        onPointerMove={() => {
                          if (activeKey === key || pointerFocusKey.current === key) return
                          pointerFocusKey.current = key
                          startTransition(() => setFocusedKey(key))
                        }}>
                        <ModelSelectorRow
                          selected={selected}
                          focused={activeKey === key}
                          disabled={disabled || !!restriction}
                          showSelectedIndicator={selected}
                          onSelect={() => void select(row)}
                          optionProps={{
                            id: optionId(key),
                            'aria-label': label,
                            'aria-description': details
                          }}
                          leading={
                            <LocalAgentModelAvatar
                              model={model}
                              presetId={presetId}
                              size={24}
                              className="rounded-full border border-border"
                            />
                          }
                          trailing={
                            rowTags.length > 0 ? (
                              <div className="ml-2 flex h-[18px] max-w-[65%] shrink-0 items-center justify-end gap-1 overflow-hidden">
                                {rowTags.map((tag) => (
                                  <ModelTag
                                    key={`${key}-${tag}`}
                                    tag={tag}
                                    size={9}
                                    showLabel={false}
                                    showTooltip
                                    className="h-full items-center"
                                  />
                                ))}
                              </div>
                            ) : undefined
                          }>
                          <div
                            className="min-w-0 truncate"
                            title={[label, model?.description, restriction].filter(Boolean).join('\n')}>
                            {label}
                          </div>
                        </ModelSelectorRow>
                      </div>
                    )
                  }}
                </DynamicVirtualList>
              </div>
            ) : models.length > 0 ? (
              <div className="text-muted-foreground px-3 py-4 text-center text-xs">{t('models.no_matches')}</div>
            ) : null}
          </div>
        </PortalContainerProvider>
      )}
    </SelectorShell>
  )
}
