import { ChevronRight, Play, Trash2 } from 'lucide-react'
import type { KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, Switch, Tooltip } from '@cherrystudio/ui'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { SettingRow } from '@renderer/components/SettingsPrimitives'
import { useSkillMutationsById } from '@renderer/hooks/resourceCatalog'
import { useTextOverflow } from '@renderer/hooks/useTextOverflow'
import { toast } from '@renderer/services/toast'
import type { ResourceItem } from '@renderer/types/resourceCatalog'
import { RESOURCE_TYPE_META } from '@renderer/utils/resourceCatalog'
import { resolveSkillGlobalToggleDisabledReason } from '@renderer/utils/skillGlobalToggle'
import { cn } from '@renderer/utils/style'
import type { Group } from '@shared/data/types/group'
import { isPluginManagedSkill, resolveEffectiveSkillSource } from '@shared/utils/pluginClassification'

import { MarketplaceSkillIcon } from './MarketplaceSkillIcon'
import { ResourceCardMenu } from './ResourceCardMenu'
import { SkillSourceBadge } from './SkillSourceBadge'

// Cards expose their primary action on the outer element, so keyboard users need
// Enter/Space to mirror the pointer click. Guard on the event target: a key press on
// a nested action button (More / Delete / Add / Go-to-chat) bubbles up to the card,
// and without this it would also fire the card's primary action.
function activateCardOnKeyDown(event: KeyboardEvent<HTMLDivElement>, activate: () => void) {
  if (event.target !== event.currentTarget) return
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    activate()
  }
}

interface ResourceCardProps {
  resource: ResourceItem
  variant?: 'library' | 'settings'
  allGroups: Group[]
  onDelete: (resource: ResourceItem) => void
  onDuplicate: (resource: ResourceItem) => void
  onEdit: (resource: ResourceItem) => void
  onExport: (resource: ResourceItem) => void
  onLaunchSkill?: (resource: ResourceItem) => void
  onManagePlugin?: (pluginId?: string) => void
}

function hasOverflowActions(resource: ResourceItem) {
  return resource.type === 'assistant' || resource.type === 'agent' || resource.type === 'skill'
}

function SkillGlobalToggle({
  resource,
  disabledReason
}: {
  resource: Extract<ResourceItem, { type: 'skill' }>
  disabledReason?: string
}) {
  const { t } = useTranslation()
  const { updateGlobalEnabled, isUpdating } = useSkillMutationsById(resource.id)
  const isDisabled = isUpdating || disabledReason !== undefined

  const handleCheckedChange = async (checked: boolean) => {
    if (isDisabled) return
    try {
      await updateGlobalEnabled(checked)
    } catch {
      toast.error(t('settings.skills.toggleFailed', { name: resource.name }))
    }
  }

  return (
    <Tooltip title={disabledReason ?? t('settings.skills.globalEnabled')} asChild>
      <span className="inline-flex shrink-0">
        <Switch
          size="sm"
          checked={resource.raw.isGlobalEnabled}
          disabled={isDisabled}
          aria-description={disabledReason}
          aria-label={t('settings.skills.globalToggle', { name: resource.name })}
          onCheckedChange={handleCheckedChange}
        />
      </span>
    </Tooltip>
  )
}

export function ResourceCard({
  resource: r,
  variant = 'library',
  allGroups,
  onDelete,
  onDuplicate,
  onEdit,
  onExport,
  onLaunchSkill,
  onManagePlugin
}: ResourceCardProps) {
  const { t } = useTranslation()
  const extensionsCtx = useOptionalExtensionsContext()
  const cfg = RESOURCE_TYPE_META[r.type]
  const isSettings = variant === 'settings'
  const isSkillSettings = isSettings && r.type === 'skill'
  const isAgentSettings = isSettings && r.type === 'agent'
  const [descriptionRef, descriptionOverflows] = useTextOverflow<HTMLParagraphElement>(r.description ?? '')
  const ownershipContext = extensionsCtx
    ? {
        truePluginIds: extensionsCtx.truePluginIds,
        standaloneWrapperIds: extensionsCtx.standaloneSkillWrapperIds,
        localStandaloneWrapperIds: extensionsCtx.localStandaloneSkillWrapperIds
      }
    : undefined
  const isPluginSkill = r.type === 'skill' && isPluginManagedSkill(r.raw, ownershipContext)
  const effectiveSkillSource = r.type === 'skill' ? resolveEffectiveSkillSource(r.raw, ownershipContext) : undefined
  const showTypeIcon = r.type === 'skill'
  const TypeIcon = cfg.icon
  const showOverflowMenu = hasOverflowActions(r)
  const visibleGroup = r.type === 'assistant' ? r.groupName : undefined
  const rawSkillVersion = r.type === 'skill' ? r.raw.version?.trim() : undefined
  const skillVersion = rawSkillVersion && rawSkillVersion !== '0.0.0' ? rawSkillVersion : undefined
  const ContentRow = isSettings ? SettingRow : 'div'

  return (
    <div
      className={cn(
        'group relative cursor-pointer',
        isSettings
          ? 'rounded-md bg-transparent'
          : 'rounded-lg border border-border-subtle bg-[var(--resource-card-background,var(--card))] transition-[border-color,box-shadow] hover:shadow-sm focus-visible:border-ring'
      )}
      style={
        r.type === 'skill' && !isSkillSettings
          ? { backgroundColor: 'var(--settings-group-background, var(--card))' }
          : undefined
      }
      role="button"
      tabIndex={0}
      aria-label={r.name}
      onClick={() => onEdit(r)}
      onKeyDown={(e) => activateCardOnKeyDown(e, () => onEdit(r))}>
      <div className={isSettings ? 'py-1' : 'p-3.5'}>
        <ContentRow className={isSettings ? 'flex-nowrap gap-3' : 'flex items-center gap-3'}>
          {isSkillSettings ? (
            <MarketplaceSkillIcon skill={{ icon: null, sourceUrl: r.raw.sourceUrl ?? null }} size="sm" />
          ) : (
            <div
              className={cn(
                'flex shrink-0 items-center justify-center rounded-lg text-base',
                isAgentSettings ? 'size-8' : 'size-10',
                showTypeIcon ? cfg.color : 'bg-secondary text-secondary-foreground'
              )}>
              {showTypeIcon ? (
                <TypeIcon size={20} aria-hidden className="lucide-custom" />
              ) : (
                <AssistantAvatarImage
                  src={r.avatarSrc}
                  alt={r.name}
                  className={cn('rounded-lg object-cover', isAgentSettings ? 'size-8' : 'size-10')}
                  fallback={r.avatar}
                />
              )}
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <h4 className="min-w-0 truncate text-sm leading-5 font-medium text-foreground">{r.name}</h4>
              {skillVersion && (
                <Badge
                  variant="secondary"
                  className={cn(
                    'shrink-0 border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground',
                    isSkillSettings && 'bg-transparent px-0'
                  )}>
                  {skillVersion}
                </Badge>
              )}
              {r.type === 'skill' && effectiveSkillSource ? (
                <SkillSourceBadge
                  source={effectiveSkillSource}
                  sourceUrl={r.raw.sourceUrl}
                  className={isSkillSettings ? 'border border-border bg-transparent text-muted-foreground' : undefined}
                />
              ) : null}
            </div>
            {(!isSettings || r.description) && (
              <Tooltip
                title={r.description}
                delay={1000}
                isDisabled={!isSettings}
                isOpen={descriptionOverflows ? undefined : false}
                asChild>
                <p
                  ref={isSettings ? descriptionRef : undefined}
                  className="mt-0.5 truncate text-xs leading-4 text-muted-foreground"
                  tabIndex={isSettings && descriptionOverflows ? 0 : undefined}>
                  {r.description}
                </p>
              </Tooltip>
            )}
            {visibleGroup && (
              <div className="mt-1.5 flex min-w-0 items-center gap-1">
                <Badge
                  variant="secondary"
                  className="max-w-24 truncate border-0 bg-secondary px-1.5 py-px text-xs text-muted-foreground">
                  {visibleGroup}
                </Badge>
              </div>
            )}
          </div>
          {isAgentSettings && (
            <span
              aria-hidden
              className="inline-flex h-8 shrink-0 items-center gap-1 px-2 text-xs text-muted-foreground group-hover:text-foreground">
              {t('common.edit')}
              <ChevronRight className="size-3.5" />
            </span>
          )}
          <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
            {r.type === 'skill' && isSettings ? (
              <div className="flex items-center gap-3">
                {onLaunchSkill ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => onLaunchSkill(r)}
                    className="h-8 gap-1.5 text-muted-foreground">
                    <Play size={12} aria-hidden />
                    {t('settings.skills.tryNow')}
                  </Button>
                ) : null}
                <SkillGlobalToggle
                  resource={r}
                  disabledReason={resolveSkillGlobalToggleDisabledReason(r.raw, extensionsCtx, t)}
                />
                <ResourceCardMenu
                  resource={r}
                  onDuplicate={onDuplicate}
                  onDelete={onDelete}
                  onExport={onExport}
                  onManagePlugin={onManagePlugin}
                  allGroups={allGroups}
                  triggerClassName="size-8 text-muted-foreground hover:text-foreground"
                />
              </div>
            ) : showOverflowMenu ? (
              <ResourceCardMenu
                resource={r}
                onDuplicate={onDuplicate}
                onDelete={onDelete}
                onExport={onExport}
                onManagePlugin={onManagePlugin}
                allGroups={allGroups}
                triggerClassName={cn(
                  'text-muted-foreground hover:text-foreground',
                  isSettings
                    ? 'size-8'
                    : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100'
                )}
              />
            ) : !isPluginSkill ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t('common.delete')}
                onClick={() => onDelete(r)}
                className="text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-error-subtle hover:text-error-subtle-foreground focus-visible:opacity-100">
                <Trash2 size={12} className="lucide-custom" />
              </Button>
            ) : null}
          </div>
        </ContentRow>
      </div>
    </div>
  )
}
