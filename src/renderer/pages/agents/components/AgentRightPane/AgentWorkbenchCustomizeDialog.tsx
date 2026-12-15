import { ArrowDown, ArrowUp, GripVertical, Pin, PinOff, RotateCcw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ReorderableList,
  ScrollArea,
  Switch
} from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import { useAgentWorkbench, type WorkbenchToolItem } from './AgentWorkbenchContext'

export function AgentWorkbenchCustomizeDialog() {
  const { t } = useTranslation()
  const {
    customizeOpen,
    setCustomizeOpen,
    orderedTools,
    pinnedTools,
    reorderGridTools,
    moveTool,
    reorderPins,
    movePin,
    togglePin,
    setToolHidden,
    restoreDefaults
  } = useAgentWorkbench()

  const allToolIds = orderedTools.map((tool) => tool.id)

  return (
    <Dialog open={customizeOpen} onOpenChange={setCustomizeOpen}>
      <DialogContent size="default" data-testid="workbench-customize-dialog" className="flex max-h-[85vh] flex-col">
        <DialogHeader>
          <DialogTitle>{t('agent.workbench.customize.title')}</DialogTitle>
        </DialogHeader>

        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-5 py-1 pr-2">
            <section className="flex flex-col gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">
                {t('agent.workbench.customize.tools_heading')}
              </h3>
              <ReorderableList
                items={[...orderedTools]}
                getId={(tool) => tool.id}
                dragHandle
                direction="vertical"
                gap={6}
                onReorder={(nextItems: WorkbenchToolItem[]) => reorderGridTools(nextItems.map((item) => item.id))}
                renderItem={(tool, index, { dragHandleProps }) => {
                  const Icon = tool.icon
                  return (
                    <div
                      data-testid={`workbench-customize-row-${tool.id}`}
                      className="flex items-center gap-2 rounded-lg border border-border/75 bg-background/60 px-2.5 py-2">
                      <span
                        ref={dragHandleProps?.ref}
                        aria-hidden="true"
                        className="cursor-grab text-muted-foreground active:cursor-grabbing">
                        <GripVertical className="size-3.5" />
                      </span>
                      <Icon className="size-4 shrink-0 text-foreground" />
                      <span
                        className={cn(
                          'min-w-0 flex-1 truncate text-sm font-medium',
                          tool.hidden ? 'text-muted-foreground line-through' : 'text-foreground'
                        )}>
                        {tool.label}
                      </span>

                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          disabled={index === 0}
                          aria-label={t('agent.workbench.customize.move_up', { name: tool.label })}
                          data-testid={`workbench-customize-up-${tool.id}`}
                          onClick={() => moveTool(tool.id, -1, allToolIds)}>
                          <ArrowUp className="size-3.5" />
                        </Button>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          disabled={index === orderedTools.length - 1}
                          aria-label={t('agent.workbench.customize.move_down', { name: tool.label })}
                          data-testid={`workbench-customize-down-${tool.id}`}
                          onClick={() => moveTool(tool.id, 1, allToolIds)}>
                          <ArrowDown className="size-3.5" />
                        </Button>
                        <Button
                          size="icon-sm"
                          variant={tool.pinned ? 'secondary' : 'ghost'}
                          aria-label={
                            tool.pinned
                              ? t('agent.workbench.unpin_tool_name', { name: tool.label })
                              : t('agent.workbench.pin_tool_name', { name: tool.label })
                          }
                          aria-pressed={tool.pinned}
                          data-testid={`workbench-customize-pin-${tool.id}`}
                          onClick={() => togglePin(tool.id)}>
                          {tool.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                        </Button>
                        <Switch
                          size="sm"
                          checked={!tool.hidden}
                          aria-label={t('agent.workbench.customize.toggle_visibility', { name: tool.label })}
                          data-testid={`workbench-customize-visible-${tool.id}`}
                          onCheckedChange={(checked) => setToolHidden(tool.id, !checked)}
                        />
                      </div>
                    </div>
                  )
                }}
              />
            </section>

            {pinnedTools.length > 0 && (
              <section className="flex flex-col gap-2">
                <h3 className="text-xs font-medium text-muted-foreground">
                  {t('agent.workbench.customize.pins_heading')}
                </h3>
                <ReorderableList
                  items={[...pinnedTools]}
                  getId={(tool) => tool.id}
                  dragHandle
                  direction="vertical"
                  gap={6}
                  onReorder={(nextItems: WorkbenchToolItem[]) => reorderPins(nextItems.map((item) => item.id))}
                  renderItem={(tool, index, { dragHandleProps }) => {
                    const Icon = tool.icon
                    return (
                      <div
                        data-testid={`workbench-customize-pin-row-${tool.id}`}
                        className="flex items-center gap-2 rounded-lg border border-border/75 bg-background/60 px-2.5 py-1.5">
                        <span
                          ref={dragHandleProps?.ref}
                          aria-hidden="true"
                          className="cursor-grab text-muted-foreground active:cursor-grabbing">
                          <GripVertical className="size-3.5" />
                        </span>
                        <Icon className="size-3.5 shrink-0 text-foreground" />
                        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                          {tool.label}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            disabled={index === 0}
                            aria-label={t('agent.workbench.customize.move_pin_up', { name: tool.label })}
                            data-testid={`workbench-customize-pin-up-${tool.id}`}
                            onClick={() => movePin(tool.id, -1)}>
                            <ArrowUp className="size-3.5" />
                          </Button>
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            disabled={index === pinnedTools.length - 1}
                            aria-label={t('agent.workbench.customize.move_pin_down', { name: tool.label })}
                            data-testid={`workbench-customize-pin-down-${tool.id}`}
                            onClick={() => movePin(tool.id, 1)}>
                            <ArrowDown className="size-3.5" />
                          </Button>
                        </div>
                      </div>
                    )
                  }}
                />
              </section>
            )}
          </div>
        </ScrollArea>

        <DialogFooter className="flex items-center justify-between gap-2 sm:justify-between">
          <Button size="sm" variant="ghost" data-testid="workbench-customize-restore" onClick={restoreDefaults}>
            <RotateCcw className="size-3.5" />
            {t('agent.workbench.restore_defaults')}
          </Button>
          <Button size="sm" variant="default" onClick={() => setCustomizeOpen(false)}>
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
