import { Pencil, Settings2, Trash } from 'lucide-react'
import type React from 'react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import SelectionActionIcon from '@renderer/components/selection/SelectionActionIcon'
import { SELECTION_AGENT_ISSUE_LABEL_KEYS } from '@renderer/utils/selectionAction'
import { cn } from '@renderer/utils/style'
import { SELECTION_BUILTIN_ACTION_ID, type SelectionAction } from '@shared/types/selection'

import type { SelectionActionAgentInfo } from '../hooks/useSettingsActionsList'

interface ActionItemProps {
  item: SelectionAction
  dragDisabled: boolean
  onEdit: (item: SelectionAction) => void
  onDelete: (id: string) => void
  getSearchEngineInfo: (engine: string) => { icon: any; name: string } | null
  getAgentInfo: (item: SelectionAction) => SelectionActionAgentInfo | null
}

const ActionsListItem = memo(
  ({ item, dragDisabled, onEdit, onDelete, getSearchEngineInfo, getAgentInfo }: ActionItemProps) => {
    const { t } = useTranslation()
    const isEnabled = item.enabled
    const agentInfo = getAgentInfo(item)

    return (
      <Item className={dragDisabled ? 'cursor-default' : 'cursor-move'}>
        <ItemLeft>
          <ItemIcon disabled={!isEnabled}>
            <SelectionActionIcon
              name={item.icon}
              size={16}
              fallback={() => <div style={{ width: 16, height: 16 }} />}
            />
          </ItemIcon>
          <ItemName disabled={!isEnabled}>{item.isBuiltIn ? t(item.name) : item.name}</ItemName>
          {item.isBuiltIn && item.id === SELECTION_BUILTIN_ACTION_ID.SEARCH && item.searchEngine && (
            <ItemDescription>
              {getSearchEngineInfo(item.searchEngine)?.icon}
              <span className="truncate">{getSearchEngineInfo(item.searchEngine)?.name}</span>
            </ItemDescription>
          )}
          {agentInfo?.agent && (
            <ItemDescription>
              <span aria-hidden="true">
                <AssistantAvatarImage alt="" size={16} animated={false} fallback={agentInfo.agent.emoji} />
              </span>
              <span className="truncate">{agentInfo.agent.name}</span>
            </ItemDescription>
          )}
          {agentInfo?.issue && (
            <ItemDescription className="text-warning">
              {t(SELECTION_AGENT_ISSUE_LABEL_KEYS[agentInfo.issue])}
            </ItemDescription>
          )}
        </ItemLeft>

        <ActionOperations item={item} onEdit={onEdit} onDelete={onDelete} />
      </Item>
    )
  }
)

interface ActionOperationsProps {
  item: SelectionAction
  onEdit: (item: SelectionAction) => void
  onDelete: (id: string) => void
}

const ActionOperations = memo(({ item, onEdit, onDelete }: ActionOperationsProps) => {
  const { t } = useTranslation()
  const editLabel = t('common.edit')
  const deleteLabel = t('common.delete')
  if (!item.isBuiltIn) {
    return (
      <UserActionOpSection>
        <Tooltip content={editLabel} asChild>
          <Button variant="ghost" size="icon-sm" className="size-8" aria-label={editLabel} onClick={() => onEdit(item)}>
            <Pencil />
          </Button>
        </Tooltip>
        <Tooltip content={deleteLabel} asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-8 hover:text-destructive"
            aria-label={deleteLabel}
            onClick={() => onDelete(item.id)}>
            <Trash />
          </Button>
        </Tooltip>
      </UserActionOpSection>
    )
  }

  if (item.id === SELECTION_BUILTIN_ACTION_ID.SEARCH || item.id === SELECTION_BUILTIN_ACTION_ID.ASK_AGENT) {
    return (
      <UserActionOpSection>
        <Tooltip content={editLabel} asChild>
          <Button variant="ghost" size="icon-sm" className="size-8" aria-label={editLabel} onClick={() => onEdit(item)}>
            <Settings2 />
          </Button>
        </Tooltip>
      </UserActionOpSection>
    )
  }

  return null
})

const Item = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div
    className={cn('flex min-h-11 items-center justify-between gap-2 border-b border-border/70 text-sm', className)}
    {...props}
  />
)

const ItemLeft = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex min-w-0 flex-1 items-center gap-2', className)} {...props} />
)

const ItemName = ({
  className,
  disabled,
  ...props
}: React.ComponentPropsWithoutRef<'span'> & { disabled: boolean }) => (
  <span
    className={cn('min-w-0 truncate', disabled ? 'text-foreground-disabled' : 'text-foreground', className)}
    {...props}
  />
)

const ItemIcon = ({ className, disabled, ...props }: React.ComponentPropsWithoutRef<'div'> & { disabled: boolean }) => (
  <div
    className={cn(
      'flex shrink-0 items-center justify-center',
      disabled ? 'text-foreground-disabled' : 'text-muted-foreground',
      className
    )}
    {...props}
  />
)

const ItemDescription = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex min-w-0 items-center gap-1 truncate text-xs text-muted-foreground', className)} {...props} />
)

const UserActionOpSection = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex shrink-0 items-center gap-1', className)} {...props} />
)

export default ActionsListItem
