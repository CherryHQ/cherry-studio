import { RotateCcw, Shapes, Smile } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { EmojiPicker } from '@renderer/components/EmojiPicker'
import { parseWorkspaceIcon, WORKSPACE_ICON_IDS } from '@shared/data/api/schemas/agentWorkspaces'

import { WORKSPACE_LUCIDE_ICONS, WorkspaceIcon } from './WorkspaceIcon'

type IconPickerTab = 'icons' | 'emoji'

export interface WorkspaceIconPickerProps {
  readonly value: string | null
  readonly onChange: (icon: string | null) => void
  readonly disabled?: boolean
  readonly portalContainer?: HTMLElement | null
}

export function WorkspaceIconPicker({ value, onChange, disabled, portalContainer }: WorkspaceIconPickerProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const parsed = parseWorkspaceIcon(value)
  const [activeTab, setActiveTab] = useState<IconPickerTab>(parsed?.kind === 'emoji' ? 'emoji' : 'icons')

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip content={t('agent.workspace.create.icon_aria')}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="icon"
            disabled={disabled}
            aria-label={t('agent.workspace.create.icon_aria')}
            className="size-9 shrink-0 rounded-lg border-border bg-background text-foreground shadow-none hover:bg-muted/60">
            <WorkspaceIcon icon={value} size={18} />
          </Button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        portalContainer={portalContainer ?? undefined}
        align="start"
        className="max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-2rem)] overflow-x-hidden overflow-y-auto p-0">
        <div className="flex items-center justify-between gap-2 px-3 pt-3">
          <span className="font-medium text-foreground text-sm">{t('agent.workspace.create.icon_aria')}</span>
          {value ? (
            <Tooltip content={t('agent.workspace.create.icon_reset')}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('agent.workspace.create.icon_reset')}
                onClick={() => {
                  onChange(null)
                  setOpen(false)
                }}
                className="size-7 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground">
                <RotateCcw className="size-3.5" aria-hidden="true" />
              </Button>
            </Tooltip>
          ) : null}
        </div>
        <Tabs
          value={activeTab}
          onValueChange={(next) => setActiveTab(next as IconPickerTab)}
          className="mt-2 flex flex-col">
          <div className="px-3">
            <TabsList className="grid h-8 w-full grid-cols-2">
              <TabsTrigger value="icons" className="gap-1.5 text-xs">
                <Shapes className="size-3.5" aria-hidden="true" />
                {t('agent.workspace.create.icon_tab_icons')}
              </TabsTrigger>
              <TabsTrigger value="emoji" className="gap-1.5 text-xs">
                <Smile className="size-3.5" aria-hidden="true" />
                {t('agent.workspace.create.icon_tab_emoji')}
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="icons" className="m-0 p-3">
            <div
              role="radiogroup"
              aria-label={t('agent.workspace.create.icon_tab_icons')}
              className="grid grid-cols-7 gap-1.5">
              {WORKSPACE_ICON_IDS.map((iconId) => {
                const IconComponent = WORKSPACE_LUCIDE_ICONS[iconId]
                const iconValue = `lucide:${iconId}`
                const selected = value === iconValue || (!value && iconId === 'folder')
                return (
                  <button
                    key={iconId}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={iconId}
                    onClick={() => {
                      onChange(iconId === 'folder' ? null : iconValue)
                      setOpen(false)
                    }}
                    className={cn(
                      'flex size-9 cursor-pointer items-center justify-center rounded-lg border text-foreground transition-colors hover:bg-muted/70',
                      selected
                        ? 'border-border-selected bg-muted text-foreground'
                        : 'border-transparent bg-transparent text-muted-foreground'
                    )}>
                    <IconComponent className="size-4" aria-hidden="true" />
                  </button>
                )
              })}
            </div>
          </TabsContent>

          <TabsContent value="emoji" className="m-0 w-full min-w-0">
            <EmojiPicker
              onEmojiClick={(emoji) => {
                onChange(`emoji:${emoji}`)
                setOpen(false)
              }}
            />
          </TabsContent>
        </Tabs>
      </PopoverContent>
    </Popover>
  )
}
