import { GripVertical, MoreVertical, RotateCcw } from 'lucide-react'
import { type ComponentProps, type ReactNode, useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger, ReorderableList, Switch } from '@cherrystudio/ui'
import type { AgentDetailsSectionConfig } from '@shared/data/preference/preferenceTypes'

type SectionItem = AgentDetailsSectionConfig & { label: string; icon: ReactNode }

export function AgentDetailsCustomize({
  items,
  navigation = [],
  onChange,
  onReset,
  isDefault
}: {
  navigation?: SectionItem[]
  items: SectionItem[]
  onChange: (items: AgentDetailsSectionConfig[]) => void
  onReset: () => void
  isDefault: boolean
}) {
  const { t } = useTranslation()
  const titleId = useId()
  const draggingRef = useRef(false)
  const switchIdPrefix = useId()
  const allItems = [...navigation, ...items]
  const nameOf = (id: string | number) => allItems.find((item) => item.id === id)?.label ?? String(id)
  const accessibility = {
    screenReaderInstructions: { draggable: t('agent.right_pane.details.drag_instructions') },
    announcements: {
      onDragStart: ({ activeId }) => t('chat.input.toolbar.drag.picked_up', { name: nameOf(activeId) }),
      onDragOver: ({ activeId, overId }) =>
        overId !== null
          ? t('chat.input.toolbar.drag.over', { name: nameOf(activeId), over: nameOf(overId) })
          : undefined,
      onDragEnd: ({ activeId }) => t('chat.input.toolbar.drag.dropped', { name: nameOf(activeId) }),
      onDragCancel: ({ activeId }) => t('chat.input.toolbar.drag.cancelled', { name: nameOf(activeId) })
    }
  } satisfies ComponentProps<typeof ReorderableList<SectionItem>>['accessibility']

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t('agent.right_pane.details.customize')}
          className="text-muted-foreground">
          <MoreVertical className="size-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        onEscapeKeyDown={(event) => {
          if (draggingRef.current) event.preventDefault()
        }}
        align="end"
        alignOffset={-8}
        className="w-58 max-w-[calc(100vw_-_24px)] p-1.5"
        aria-labelledby={titleId}>
        <div id={titleId} className="px-2 py-1.5 text-sm font-medium text-popover-foreground">
          {t('agent.right_pane.details.customize')}
        </div>
        <div className="max-h-[min(60vh,24rem)] overflow-y-auto overscroll-contain">
          {[navigation, items].map(
            (group) =>
              group.length > 0 && (
                <div key={group === navigation ? 'navigation' : 'sections'}>
                  {navigation.length > 0 && (
                    <div className="px-2 py-1 text-xs font-medium text-muted-foreground">
                      {t(group === navigation ? 'sidebar.navigation_mode' : 'agent.right_pane.tabs.details')}
                    </div>
                  )}
                  <ReorderableList
                    items={group}
                    getId={(item) => item.id}
                    onReorder={(next) =>
                      onChange(
                        (group === navigation ? [...next, ...items] : [...navigation, ...next]).map(
                          ({ id, visible }) => ({ id, visible })
                        )
                      )
                    }
                    onDragStateChange={(dragging) => {
                      draggingRef.current = dragging
                    }}
                    direction="vertical"
                    gap={1}
                    dragHandle
                    accessibility={accessibility}
                    itemStyle={{ cursor: 'default' }}
                    renderItem={(item, _index, { dragging, dragHandleProps }) => {
                      const switchId = `${switchIdPrefix}-${item.id}`
                      return (
                        <div className="group/row flex min-h-9 items-center gap-1.5 rounded-md py-1 ps-1.25 pe-2">
                          <button
                            type="button"
                            {...dragHandleProps}
                            data-dragging={dragging ? 'true' : 'false'}
                            className="flex size-5 shrink-0 cursor-grab touch-none items-center justify-center rounded-sm text-foreground-tertiary transition-colors duration-100 ease-out group-hover/row:text-muted-foreground hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground active:cursor-grabbing data-[dragging=true]:cursor-grabbing data-[dragging=true]:text-foreground"
                            aria-label={t('chat.input.toolbar.drag_handle', { name: item.label })}>
                            <GripVertical className="size-3.5" />
                          </button>
                          <label
                            htmlFor={switchId}
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 select-none">
                            <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-3.5">
                              {item.icon}
                            </span>
                            <span className="min-w-0 flex-1 text-[13px] leading-4.5">{item.label}</span>
                          </label>
                          <Switch
                            id={switchId}
                            size="xs"
                            checked={item.visible}
                            aria-label={item.label}
                            onCheckedChange={(visible) =>
                              onChange(
                                allItems.map(({ id, visible: current }) => ({
                                  id,
                                  visible: id === item.id ? visible : current
                                }))
                              )
                            }
                          />
                        </div>
                      )
                    }}
                  />
                </div>
              )
          )}
        </div>
        <div className="mx-1.5 my-1 h-px bg-border-subtle" />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 w-full justify-start gap-2 rounded-md ps-2 pe-2.5 text-[13px] text-muted-foreground hover:text-foreground"
          disabled={isDefault}
          onClick={onReset}>
          <RotateCcw className="size-3.5" />
          {t('chat.input.toolbar.restore_default')}
        </Button>
      </PopoverContent>
    </Popover>
  )
}
