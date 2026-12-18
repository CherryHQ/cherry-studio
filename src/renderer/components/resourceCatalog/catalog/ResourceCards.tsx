import { MessageSquare, Trash2 } from 'lucide-react'
import type { KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'

import { Avatar, AvatarFallback, AvatarImage, Badge, Button, Switch, Tooltip } from '@cherrystudio/ui'
import AppLogo from '@renderer/assets/images/logo.png'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import {
  ExtensionsRowAction,
  extensionsListRowClassName,
  extensionsRowMoreClassName
} from '@renderer/components/extensions/ExtensionsList'
import { useSkillMutationsById } from '@renderer/hooks/resourceCatalog'
import { toast } from '@renderer/services/toast'
import type { ResourceItem } from '@renderer/types/resourceCatalog'
import { getMonogram } from '@renderer/utils/monogram'
import { RESOURCE_TYPE_META } from '@renderer/utils/resourceCatalog'
import { getSkillSourceAvatarUrl } from '@renderer/utils/skillSourceAvatar'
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
  /** Settings rows show a chat action when given. */
  onStartChat?: (resource: ResourceItem) => void
}

function hasOverflowActions(resource: ResourceItem) {
  return resource.type === 'assistant' || resource.type === 'agent' || resource.type === 'skill'
}

function SkillGlobalToggle({ resource }: { resource: Extract<ResourceItem, { type: 'skill' }> }) {
  const { t } = useTranslation()
  const { updateGlobalEnabled, isUpdating } = useSkillMutationsById(resource.id)

  const handleCheckedChange = async (checked: boolean) => {
    try {
      await updateGlobalEnabled(checked)
    } catch {
      toast.error(t('settings.skills.toggleFailed', { name: resource.name }))
    }
  }

  return (
    <Tooltip title={t('settings.skills.globalEnabled')} asChild>
      <span className="inline-flex shrink-0">
        <Switch
          size="sm"
          checked={resource.raw.isGlobalEnabled}
          disabled={isUpdating}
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
  onManagePlugin,
  onStartChat
}: ResourceCardProps) {
  const { t } = useTranslation()
  const extensionsCtx = useOptionalExtensionsContext()
  const cfg = RESOURCE_TYPE_META[r.type]
  const isSettings = variant === 'settings'
  const isPluginSkill =
    r.type === 'skill' &&
    isPluginManagedSkill(
      r.raw,
      extensionsCtx ? { standaloneWrapperIds: extensionsCtx.standaloneSkillWrapperIds } : undefined
    )
  const effectiveSkillSource =
    r.type === 'skill' ? resolveEffectiveSkillSource(r.raw, extensionsCtx?.localStandaloneSkillWrapperIds) : undefined
  const showTypeIcon = r.type === 'skill'
  const TypeIcon = cfg.icon
  const showOverflowMenu = hasOverflowActions(r)
  const visibleGroup = r.type === 'assistant' ? r.groupName : undefined
  const rawSkillVersion = r.type === 'skill' ? r.raw.version?.trim() : undefined
  const skillVersion = rawSkillVersion && rawSkillVersion !== '0.0.0' ? rawSkillVersion : undefined
  if (isSettings) {
    const isBuiltinSkill = r.type === 'skill' && effectiveSkillSource === 'builtin'
    const avatarUrl = r.type === 'skill' && !isBuiltinSkill ? getSkillSourceAvatarUrl(r.raw.sourceUrl) : null
    const chatLabel = r.type === 'skill' ? t('settings.skills.tryNow') : t('library.assistant_catalog.go_to_chat')
    const onChat = r.type === 'skill' ? onLaunchSkill : onStartChat
    return (
      <div
        className={cn(extensionsListRowClassName, 'flex min-w-0 items-center gap-3 focus-visible:ring-ring/50')}
        role="button"
        tabIndex={0}
        aria-label={r.name}
        onClick={() => onEdit(r)}
        onKeyDown={(e) => activateCardOnKeyDown(e, () => onEdit(r))}>
        {r.type !== 'skill' ? (
          <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-secondary text-xl text-secondary-foreground">
            <AssistantAvatarImage
              src={r.avatarSrc}
              alt={r.name}
              className="size-10 rounded-xl object-cover"
              fallback={r.avatar}
            />
          </div>
        ) : isBuiltinSkill || avatarUrl ? (
          <Avatar className="size-10 shrink-0 rounded-xl border border-border-subtle" aria-hidden="true">
            <AvatarImage src={isBuiltinSkill ? AppLogo : avatarUrl!} alt="" />
            <AvatarFallback className="rounded-[inherit] bg-background text-sm font-medium text-muted-foreground">
              {getMonogram(r.name)}
            </AvatarFallback>
          </Avatar>
        ) : (
          <MarketplaceSkillIcon skill={{ icon: null, sourceUrl: null }} name={r.name} />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <h4 className="min-w-0 truncate text-sm leading-5 font-medium text-foreground">{r.name}</h4>
            {skillVersion && (
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{skillVersion}</span>
            )}
            {r.type === 'skill' && effectiveSkillSource ? (
              <SkillSourceBadge source={effectiveSkillSource} sourceUrl={r.raw.sourceUrl} />
            ) : null}
          </div>
          {r.description ? (
            <Tooltip title={r.description} delay={1000} asChild>
              <p className="mt-0.5 truncate text-xs leading-4 text-muted-foreground">{r.description}</p>
            </Tooltip>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2" onClick={(e) => e.stopPropagation()}>
          {onChat ? (
            <ExtensionsRowAction label={chatLabel} aria-label={`${chatLabel}: ${r.name}`} onClick={() => onChat(r)}>
              <MessageSquare />
            </ExtensionsRowAction>
          ) : null}
          {r.type === 'skill' ? <SkillGlobalToggle resource={r} /> : null}
          {showOverflowMenu ? (
            <ResourceCardMenu
              resource={r}
              onDuplicate={onDuplicate}
              onDelete={onDelete}
              onExport={onExport}
              onManagePlugin={onManagePlugin}
              allGroups={allGroups}
              triggerClassName={extensionsRowMoreClassName}
            />
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div
      className="group relative cursor-pointer rounded-lg border border-border-subtle bg-card transition-[border-color,box-shadow] hover:border-border-subtle hover:shadow-sm focus-visible:border-ring"
      style={r.type === 'skill' ? { backgroundColor: 'var(--settings-group-background, var(--card))' } : undefined}
      role="button"
      tabIndex={0}
      aria-label={r.name}
      onClick={() => onEdit(r)}
      onKeyDown={(e) => activateCardOnKeyDown(e, () => onEdit(r))}>
      <div className="p-3.5">
        <div className="flex items-center gap-3">
          <div
            className={cn(
              'flex size-10 shrink-0 items-center justify-center rounded-lg text-base',
              showTypeIcon ? cfg.color : 'bg-secondary text-secondary-foreground'
            )}>
            {showTypeIcon ? (
              <TypeIcon size={20} aria-hidden className="lucide-custom" />
            ) : (
              <AssistantAvatarImage
                src={r.avatarSrc}
                alt={r.name}
                className="size-10 rounded-lg object-cover"
                fallback={r.avatar}
              />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <h4 className="min-w-0 truncate text-sm leading-5 font-medium text-foreground">{r.name}</h4>
              {skillVersion && (
                <Badge
                  variant="secondary"
                  className="text-muted-foreground shrink-0 border-0 bg-secondary px-1.5 py-px text-xs font-normal">
                  {skillVersion}
                </Badge>
              )}
              {r.type === 'skill' && effectiveSkillSource ? (
                <SkillSourceBadge source={effectiveSkillSource} sourceUrl={r.raw.sourceUrl} />
              ) : null}
            </div>
            <p className="text-muted-foreground mt-0.5 truncate text-xs leading-4">{r.description}</p>
            {visibleGroup && (
              <div className="mt-1.5 flex min-w-0 items-center gap-1">
                <Badge
                  variant="secondary"
                  className="text-muted-foreground max-w-24 truncate border-0 bg-secondary px-1.5 py-px text-xs">
                  {visibleGroup}
                </Badge>
              </div>
            )}
          </div>
          <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
            {showOverflowMenu ? (
              <ResourceCardMenu
                resource={r}
                onDuplicate={onDuplicate}
                onDelete={onDelete}
                onExport={onExport}
                onManagePlugin={onManagePlugin}
                allGroups={allGroups}
                triggerClassName="text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100"
              />
            ) : !isPluginSkill ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t('common.delete')}
                onClick={() => onDelete(r)}
                className="text-muted-foreground hover:bg-error-subtle hover:text-error-subtle-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100">
                <Trash2 size={12} className="lucide-custom" />
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}
