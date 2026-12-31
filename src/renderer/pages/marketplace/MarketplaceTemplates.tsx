import { Check, Copy, FileText, Loader2, Plus } from 'lucide-react'
import { memo, type MouseEvent, type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { AvatarGlyph } from '@renderer/components/Avatar/AssistantAvatarImage'
import { ResourceCreateWizard } from '@renderer/components/resourceCatalog/dialogs/create'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { useAgentMutations } from '@renderer/hooks/resourceCatalog'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import type { MarketplaceTemplate } from '@renderer/types/marketplace'
import { buildCreateAgentCommand } from '@shared/ai/agentCreateCommand'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'

import {
  MarketplaceCard,
  MarketplaceCardAction,
  MarketplaceCategoryFilter,
  MarketplaceFilterBar,
  MarketplaceDetailBody,
  MarketplaceDetailFooter,
  MarketplaceDetailHeader,
  MarketplaceDetailProperties,
  MarketplaceDetailContent,
  MarketplaceGrid,
  MarketplaceEmpty,
  MarketplaceError,
  MarketplaceSkeleton
} from './MarketplaceComponents'
import { GROUP_LABEL_KEYS } from './marketplaceGroupTranslations'
import { MARKETPLACE_CATEGORY_KEYS } from './marketplaceLabels'

const logger = loggerService.withContext('MarketplaceTemplates')

/** Templates can always be added again. Cherry Assistant can be active only once. */
type AddState = 'loading' | 'available' | 'adding' | 'added'

const addLabelKey = (state: AddState) => (state === 'added' ? 'marketplace.added' : 'common.add')

function AddIcon({ state }: { state: AddState }) {
  if (state === 'adding') return <Loader2 className="size-4 animate-spin" />
  return state === 'added' ? <Check className="size-4" /> : <Plus className="size-4" />
}

function CopyDescriptionButton({ item, detail = false }: { item: MarketplaceTemplate; detail?: boolean }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useTemporaryValue(false)
  const copyText = item.description.trim() ? item.description : item.prompt
  if (!copyText.trim()) return detail ? <span /> : null

  const copyLabel = t(item.description.trim() ? 'marketplace.copy_description' : 'marketplace.copy_instructions')
  const title = copied ? t('common.copied') : copyLabel
  const icon = copied ? <Check className="lucide-custom size-4 text-success" /> : <Copy className="size-4" />

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(copyText)
      setCopied(true)
      toast.success(t('message.copy.success'))
    } catch {
      setCopied(false)
      toast.error(t('common.copy_failed'))
    }
  }

  return detail ? (
    <Button variant="ghost" size="sm" onClick={handleCopy}>
      {icon}
      {title}
    </Button>
  ) : (
    <MarketplaceCardAction title={title} aria-label={`${copyLabel}: ${item.name}`} onClick={handleCopy}>
      {icon}
    </MarketplaceCardAction>
  )
}

const MarketplaceTemplateCard = memo(function MarketplaceTemplateCard({
  item,
  addState,
  addLabel,
  categoryLabel,
  onOpen,
  onAdd
}: {
  item: MarketplaceTemplate
  addState: AddState
  addLabel: string
  categoryLabel: (group: string) => string
  onOpen: (item: MarketplaceTemplate, event: MouseEvent<HTMLButtonElement>) => void
  onAdd: (item: MarketplaceTemplate, event: MouseEvent<HTMLButtonElement>) => void
}) {
  const description = useMemo(
    () => item.description || item.prompt.replace(/\s+/g, ' '),
    [item.description, item.prompt]
  )
  const groupsLabel = useMemo(() => item.groups.map(categoryLabel).join(' · '), [categoryLabel, item.groups])

  return (
    <MarketplaceCard
      name={item.name}
      description={description}
      separateDescription
      icon={
        <div className="size-10 shrink-0">
          <AvatarGlyph emoji={item.avatar} className="rounded-xl" />
        </div>
      }
      onOpen={(event) => onOpen(item, event)}
      action={
        <>
          <CopyDescriptionButton item={item} />
          <MarketplaceCardAction
            title={addLabel}
            aria-label={addLabel + ': ' + item.name}
            aria-busy={addState === 'adding'}
            disabled={addState !== 'available'}
            onClick={(event) => onAdd(item, event)}>
            <AddIcon state={addState} />
          </MarketplaceCardAction>
        </>
      }>
      {item.groups.length ? (
        <div className="mt-1 flex min-w-0 items-center gap-2">
          <span className="truncate text-xs font-normal text-foreground-tertiary">{groupsLabel}</span>
        </div>
      ) : null}
    </MarketplaceCard>
  )
})

export function MarketplaceTemplates({
  items,
  query,
  preview = false,
  loading,
  error,
  retry,
  active,
  category,
  categories,
  onCategoryChange,
  toolbarActions
}: {
  items: MarketplaceTemplate[]
  query: string
  preview?: boolean
  loading: boolean
  error: unknown
  retry: () => void
  active: boolean
  category?: string
  categories?: string[]
  onCategoryChange?: (category: string) => void
  toolbarActions?: ReactNode
}) {
  const { t } = useTranslation()
  const { createAgent, isCreatingAgent } = useAgentMutations()
  // Read by role, so a large library cannot page the Assistant out.
  const {
    data: activeAssistants,
    isLoading: isLoadingAssistant,
    refetch: refetchAssistant
  } = useQuery('/agents', { query: { builtinRole: BUILTIN_AGENT_ROLE.ASSISTANT } })
  useDataChange('/agents', () => void refetchAssistant())
  const [isAddingAssistant, setIsAddingAssistant] = useState(false)
  const hasAssistant = (activeAssistants?.items ?? []).length > 0
  const assistantState: AddState = isAddingAssistant
    ? 'adding'
    : hasAssistant
      ? 'added'
      : isLoadingAssistant
        ? 'loading'
        : 'available'
  const addStateOf = useCallback(
    (item: MarketplaceTemplate): AddState => (item.isCherryAssistant ? assistantState : 'available'),
    [assistantState]
  )
  const [selected, setSelected] = useState<MarketplaceTemplate | null>(null)
  const [creating, setCreating] = useState<MarketplaceTemplate | null>(null)
  // Mounted from the first add on, so the wizard's edit dialog outlives the wizard closing.
  const [wizardMounted, setWizardMounted] = useState(false)
  useLayoutEffect(
    () => () => {
      setSelected(null)
      setCreating(null)
    },
    []
  )
  const trigger = useRef<HTMLButtonElement | null>(null)
  const categoryLabel = useCallback(
    (group: string) => {
      const key = GROUP_LABEL_KEYS.get(group) ?? MARKETPLACE_CATEGORY_KEYS[group]
      return key ? t(key) : group
    },
    [t]
  )
  const searchableItems = useMemo(
    () =>
      items.map((item) => ({
        item,
        haystack: [item.name, item.description, item.prompt, ...item.groups, ...item.groups.map(categoryLabel)]
          .join(' ')
          .toLocaleLowerCase()
      })),
    [items, categoryLabel]
  )
  const filtered = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase()
    const matched = searchableItems
      .filter(
        ({ item, haystack }) =>
          (preview || !categories || !category || item.groups.includes(category)) &&
          (!keyword || haystack.includes(keyword))
      )
      .map(({ item }) => item)
    return preview ? matched.slice(0, 6) : matched
  }, [searchableItems, query, preview, category, categories])
  const addAssistant = useCallback(async () => {
    setIsAddingAssistant(true)
    try {
      await ipcApi.request('ai.agent.assistant.add_back', { createSession: true })
      // Refresh first, so the button goes straight to Added.
      await refetchAssistant()
      toast.success(t('common.add_success'))
    } catch (error) {
      logger.error('Failed to add Cherry Assistant', error as Error)
      toast.error(t('agent.add.error.failed'))
    } finally {
      setIsAddingAssistant(false)
    }
  }, [refetchAssistant, t])
  const add = useCallback(
    (item: MarketplaceTemplate) => {
      if (item.isCherryAssistant) {
        void addAssistant()
        return
      }
      setSelected(null)
      setCreating(item)
      setWizardMounted(true)
    },
    [addAssistant]
  )
  const handleOpenTemplate = useCallback((item: MarketplaceTemplate, event: MouseEvent<HTMLButtonElement>) => {
    trigger.current = event.currentTarget
    setSelected(item)
  }, [])
  const handleAddTemplate = useCallback(
    (item: MarketplaceTemplate, event: MouseEvent<HTMLButtonElement>) => {
      trigger.current = event.currentTarget
      add(item)
    },
    [add]
  )
  const renderTemplateItem = useCallback(
    (item: MarketplaceTemplate) => {
      const addState = addStateOf(item)
      return (
        <MarketplaceTemplateCard
          item={item}
          addState={addState}
          addLabel={t(addLabelKey(addState))}
          categoryLabel={categoryLabel}
          onOpen={handleOpenTemplate}
          onAdd={handleAddTemplate}
        />
      )
    },
    [addStateOf, categoryLabel, handleAddTemplate, handleOpenTemplate, t]
  )
  const selectedAddState = selected ? addStateOf(selected) : 'available'
  return (
    <div className={preview ? '' : 'flex h-full min-h-0 flex-col'}>
      {!preview && categories && onCategoryChange ? (
        <div className="shrink-0 pr-4">
          <MarketplaceFilterBar actions={toolbarActions}>
            <MarketplaceCategoryFilter
              categories={categories}
              category={category ?? ''}
              onCategoryChange={onCategoryChange}
              categoryLabel={categoryLabel}
            />
          </MarketplaceFilterBar>
          {filtered.length > 0 && (
            <h2 className="mb-3 truncate text-sm font-medium">
              {category ? categoryLabel(category) : t('agent.sidebar_title')}
            </h2>
          )}
        </div>
      ) : null}
      {error ? (
        <MarketplaceError retry={retry} />
      ) : !filtered.length && loading ? (
        <MarketplaceSkeleton count={preview ? 6 : 12} />
      ) : !filtered.length ? (
        <MarketplaceEmpty />
      ) : null}
      <MarketplaceGrid
        resetScrollKey={preview ? undefined : `${query}:${category ?? ''}`}
        items={filtered}
        virtualized={!preview && Boolean(categories)}
        renderItem={renderTemplateItem}
      />
      <Dialog
        open={Boolean(selected) && active}
        onOpenChange={(open) => {
          if (!open) setSelected(null)
        }}>
        <MarketplaceDetailContent
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            trigger.current?.focus()
          }}>
          {selected ? (
            <>
              <MarketplaceDetailHeader
                name={selected.name}
                description={selected.description || selected.name}
                type={t('marketplace.type.agent')}
                icon={
                  <div className="size-11 shrink-0">
                    <AvatarGlyph
                      emoji={selected.avatar}
                      className="rounded-xl border border-border-subtle bg-background"
                    />
                  </div>
                }></MarketplaceDetailHeader>
              <MarketplaceDetailBody>
                {selected.groups.length ? (
                  <MarketplaceDetailProperties
                    items={[
                      { label: t('marketplace.category'), value: selected.groups.map(categoryLabel).join(' · ') }
                    ]}
                  />
                ) : null}
                {selected.description ? (
                  <p className="cursor-text text-sm leading-6 break-words whitespace-pre-wrap text-muted-foreground select-text">
                    {selected.description}
                  </p>
                ) : null}
                {selected.prompt ? (
                  <section className="space-y-2">
                    <h3 className="flex items-center gap-2 text-xs font-medium">
                      <FileText className="size-3.5 text-foreground-tertiary" />
                      {t('marketplace.instructions')}
                    </h3>
                    <p className="cursor-text text-sm leading-6 break-words whitespace-pre-wrap text-muted-foreground select-text">
                      {selected.prompt}
                    </p>
                  </section>
                ) : null}
              </MarketplaceDetailBody>
              <MarketplaceDetailFooter>
                <CopyDescriptionButton item={selected} detail />
                <Button
                  size="sm"
                  aria-busy={selectedAddState === 'adding'}
                  disabled={selectedAddState !== 'available'}
                  onClick={() => add(selected)}>
                  <AddIcon state={selectedAddState} />
                  {t(addLabelKey(selectedAddState))}
                </Button>
              </MarketplaceDetailFooter>
            </>
          ) : null}
        </MarketplaceDetailContent>
      </Dialog>
      {wizardMounted ? (
        <ResourceCreateWizard
          kind="agent"
          open={active && creating !== null}
          isSubmitting={isCreatingAgent}
          initialValues={
            creating
              ? {
                  name: creating.name,
                  description: creating.description,
                  avatar: creating.avatar,
                  prompt: creating.prompt
                }
              : undefined
          }
          onOpenChange={(open) => {
            if (!open && !isCreatingAgent) {
              setCreating(null)
              trigger.current?.focus()
            }
          }}
          onSubmit={async (values) => {
            const created = await createAgent(buildCreateAgentCommand(values))
            return created.id
          }}
          onStartConversation={(agentId) => openRoute('/app/agents', { agentId })}
        />
      ) : null}
    </div>
  )
}
