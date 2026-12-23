import { ArrowDownUp, ChevronsDownUp, ChevronsUpDown, Eye, Group, MoreHorizontal } from 'lucide-react'
import { Fragment, type ReactNode } from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'
import type { ConversationListSort, ConversationListSortBy } from '@shared/data/types/conversationList'

import { ResourceList } from './ResourceList'

type ConversationListOption<TMode extends string> = {
  label: string
  value: TMode
}

type ConversationListMenuAction = {
  active?: boolean
  icon: ReactNode
  label: string
  onSelect: () => void | Promise<void>
}

type ConversationListSectionToggle = {
  collapseLabel: string
  expandLabel: string
  ids: readonly string[]
}

export type ConversationListShowOption = {
  id: string
  label: string
  checked: boolean
  icon?: ReactNode
  suppressedByGroup?: boolean
  suppressedLabel?: string
  onToggle: (checked: boolean) => void
}

export type ConversationListShowSection = {
  id: string
  options: readonly ConversationListShowOption[]
}

export type ConversationListShowMenu = {
  label: string
  summary?: string
  sections: readonly ConversationListShowSection[]
}

type ConversationListOptionsMenuProps<TMode extends string> = {
  createGroupAction?: ConversationListMenuAction
  historyAction?: ConversationListMenuAction
  manageAction?: ConversationListMenuAction
  mode: TMode
  onChange?: (mode: TMode) => void
  options: readonly ConversationListOption<TMode>[]
  sectionToggle?: ConversationListSectionToggle
  filterMenu?: ReactNode
  showMenu?: ConversationListShowMenu
  title: string
  sort?: ConversationListSort
  onSortChange: (sort: ConversationListSort) => void
}

const SORT_LABEL_KEYS: Record<ConversationListSortBy, string> = {
  lastActivityAt: 'chat.list.sort.last_updated',
  createdAt: 'chat.list.sort.date_created',
  name: 'chat.list.sort.name',
  orderKey: 'chat.list.sort.manually'
}
const SORT_OPTIONS: ConversationListSortBy[] = ['lastActivityAt', 'createdAt', 'name', 'orderKey']

export function ConversationListOptionsMenu<TMode extends string>({
  createGroupAction,
  historyAction,
  manageAction,
  mode,
  onChange,
  options,
  sectionToggle,
  filterMenu,
  showMenu,
  title,
  sort,
  onSortChange
}: ConversationListOptionsMenuProps<TMode>) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [skipExitAnimation, setSkipExitAnimation] = useState(false)
  const selectedOption = options.find((option) => option.value === mode)
  const showSections = showMenu?.sections.filter((section) => section.options.length > 0) ?? []
  const runAfterMenuClose = (action: () => void) => {
    setOpen(false)
    window.setTimeout(action, 0)
  }

  const renderAction = (action: ConversationListMenuAction) => (
    <DropdownMenuItem
      aria-current={action.active ? 'page' : undefined}
      className={action.active ? 'bg-accent' : undefined}
      onSelect={() => {
        // Navigation hides the trigger before an animated exit can finish.
        setSkipExitAnimation(true)
        setOpen(false)
        void action.onSelect()
      }}>
      {action.icon}
      <span>{action.label}</span>
    </DropdownMenuItem>
  )

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) setSkipExitAnimation(false)
        setOpen(nextOpen)
      }}>
      <Tooltip title={t('chat.list.options')} delay={500}>
        <DropdownMenuTrigger asChild>
          <ResourceList.HeaderActionButton type="button" aria-label={t('chat.list.options')}>
            <MoreHorizontal className="block" />
          </ResourceList.HeaderActionButton>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        className={cn(
          'w-max min-w-48 max-w-(--radix-dropdown-menu-content-available-width)',
          skipExitAnimation && 'data-[state=closed]:animate-none!'
        )}>
        {onChange && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Group size={16} />
              <span className="flex-1">{title}</span>
              <span className="text-muted-foreground text-xs">{selectedOption?.label}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={mode} aria-label={title}>
                  {options.map((option) => (
                    <DropdownMenuRadioItem
                      key={option.value}
                      value={option.value}
                      onSelect={() => runAfterMenuClose(() => onChange(option.value))}>
                      {option.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
        )}
        {sort && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <ArrowDownUp size={16} />
              <span className="flex-1">{t('chat.list.sort.title')}</span>
              <span className="text-muted-foreground text-xs">{t(SORT_LABEL_KEYS[sort.by])}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={sort.by} aria-label={t('chat.list.sort.title')}>
                  {SORT_OPTIONS.map((by) => (
                    <DropdownMenuRadioItem
                      key={by}
                      value={by}
                      onSelect={() =>
                        runAfterMenuClose(() =>
                          onSortChange(
                            by === 'orderKey'
                              ? { by }
                              : { by, direction: sort.by === 'orderKey' ? 'desc' : sort.direction }
                          )
                        )
                      }>
                      {t(SORT_LABEL_KEYS[by])}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                {sort.by !== 'orderKey' && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuRadioGroup value={sort.direction} aria-label={t('chat.list.sort.direction')}>
                      {(['desc', 'asc'] as const).map((direction) => (
                        <DropdownMenuRadioItem
                          key={direction}
                          value={direction}
                          onSelect={() => runAfterMenuClose(() => onSortChange({ ...sort, direction }))}>
                          {t(direction === 'desc' ? 'chat.list.sort.descending' : 'chat.list.sort.ascending')}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </>
                )}
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
        )}
        {filterMenu}
        {showMenu && showSections.length > 0 && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Eye size={16} />
              <span className="flex-1">{showMenu.label}</span>
              {showMenu.summary && (
                <span className="text-muted-foreground text-xs tabular-nums">{showMenu.summary}</span>
              )}
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent>
                {showSections.map((section, sectionIndex) => (
                  <Fragment key={section.id}>
                    {sectionIndex > 0 && <DropdownMenuSeparator />}
                    {section.options.map((option) => (
                      <DropdownMenuCheckboxItem
                        key={option.id}
                        checked={option.checked}
                        onCheckedChange={(checked) => option.onToggle(checked === true)}
                        onSelect={(event) => event.preventDefault()}>
                        {option.icon}
                        <span className="flex-1">{option.label}</span>
                        {option.suppressedByGroup && option.suppressedLabel && (
                          <span className="ml-2 text-muted-foreground text-xs">{option.suppressedLabel}</span>
                        )}
                      </DropdownMenuCheckboxItem>
                    ))}
                  </Fragment>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
        )}
        {sectionToggle && sectionToggle.ids.length > 0 && (
          <DropdownMenuItem asChild>
            <ResourceList.SectionToggleMenuItem
              className="gap-2 rounded-sm px-2"
              expandIcon={<ChevronsUpDown size={16} />}
              collapseIcon={<ChevronsDownUp size={16} />}
              sectionIds={sectionToggle.ids}
              expandLabel={sectionToggle.expandLabel}
              collapseLabel={sectionToggle.collapseLabel}
              onClick={() => setOpen(false)}
            />
          </DropdownMenuItem>
        )}
        {(createGroupAction || historyAction || manageAction) && (
          <>
            <DropdownMenuSeparator />
            {createGroupAction && renderAction(createGroupAction)}
            {historyAction && renderAction(historyAction)}
            {manageAction && renderAction(manageAction)}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
