import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverAnchor, PopoverContent } from '@cherrystudio/ui'

export function TerminalDockHint({
  findAnchor,
  tab,
  onDisableTips,
  onDismiss,
  onMove
}: {
  findAnchor: HTMLDivElement | null
  tab: ReactNode
  onDisableTips: () => void
  onDismiss: () => void
  onMove: () => void
}) {
  const { t } = useTranslation()
  const [tabAnchor, setTabAnchor] = useState<HTMLDivElement | null>(null)

  // Keep the tab and both controls mounted. Find takes the top lane; the guide
  // follows the real Find bounds, including when its controls wrap.
  return (
    <Popover open>
      <div ref={setTabAnchor} data-slot="popover-anchor" className="inline-flex max-w-48 min-w-0 flex-1 basis-28">
        {tab}
      </div>
      <PopoverAnchor virtualRef={{ current: findAnchor ?? tabAnchor }} />
      <PopoverContent
        align="start"
        side="bottom"
        sideOffset={8}
        data-testid="workbench-terminal-dock-hint"
        className="w-72 p-3"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}>
        <div className="flex flex-col gap-2.5 text-xs">
          <p className="font-medium text-foreground">{t('agent.workbench.terminal_dock_hint')}</p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              onClick={onDisableTips}>
              {t('agent.workbench.dont_show_tips')}
            </button>
            <div className="flex items-center gap-1.5">
              <Button size="sm" variant="ghost" onClick={onDismiss}>
                {t('agent.workbench.dismiss')}
              </Button>
              <Button size="sm" variant="default" onClick={onMove}>
                {t('agent.workbench.move_tab_to_bottom_action')}
              </Button>
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
