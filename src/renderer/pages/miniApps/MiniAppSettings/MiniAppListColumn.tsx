import { ArrowLeftToLine, ArrowRightToLine } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { ScrollArea, Sortable } from '@cherrystudio/ui'
import MiniAppLogoAvatar from '@renderer/components/icons/MiniAppLogoAvatar'
import { OverflowTooltip } from '@renderer/components/OverflowTooltip'
import type { MiniApp } from '@shared/data/types/miniApp'

interface Props {
  title: string
  count: number
  apps: MiniApp[]
  /** Toggle visibility (move to the other column). */
  onToggle: (app: MiniApp) => void
  /** Reorder within this column. */
  onReorder: (oldIndex: number, newIndex: number) => void
  emptyText?: string
  /** Action shown on each row. 'hide' moves right (visible→hidden), 'show' moves left (hidden→visible). */
  toggleAction: 'hide' | 'show'
}

/** One column of the visible / hidden list pair. Fills the height of its parent row. */
const MiniAppListColumn: FC<Props> = ({ title, count, apps, onToggle, onReorder, emptyText, toggleAction }) => {
  const { t } = useTranslation()

  const Icon = toggleAction === 'hide' ? ArrowRightToLine : ArrowLeftToLine
  const getToggleLabel = (displayName: string) =>
    toggleAction === 'hide'
      ? t('settings.miniApps.hide_app', { name: displayName })
      : t('settings.miniApps.show_app', { name: displayName })

  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-1">
      {/* Secondary label — the lists themselves are the focus. Count sits next
          to its title so the relationship reads directly. */}
      <div className="flex items-center gap-1.5 px-2 text-muted-foreground">
        <span className="text-xs">{title}</span>
        <span className="text-xs tabular-nums">{count}</span>
      </div>
      {apps.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-2 py-6 text-center text-muted-foreground text-xs">
          {emptyText}
        </div>
      ) : (
        // Full-width rows: cancelled side padding plus end padding keep their halos inside the scroll clip.
        <ScrollArea
          viewportProps={{ className: 'overflow-x-hidden' }}
          contentProps={{ className: 'p-[3px]' }}
          className="-mx-[3px] min-h-0 flex-1">
          <Sortable
            items={apps}
            itemKey="appId"
            onSortEnd={({ oldIndex, newIndex }) => onReorder(oldIndex, newIndex)}
            gap={2}
            // The row wrapper is the keyboard drag stop; match the row's rounded-md so its focus halo follows the row.
            itemStyle={{ borderRadius: 'var(--radius-md)' }}
            renderItem={(app) => {
              const displayName = app.nameKey ? t(app.nameKey) : app.name

              return (
                <div
                  className="group flex w-full items-center gap-1.5 rounded-md px-2 py-0.5 transition-[color] hover:bg-accent/40 focus-visible:bg-accent"
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      onToggle(app)
                    }
                  }}
                  onClick={(e) => {
                    e.stopPropagation()
                    onToggle(app)
                  }}
                  aria-label={getToggleLabel(displayName)}>
                  {/*
                   * Preset rows carry the logo ID (e.g. "moonshot") on `app.logo`;
                   * custom rows carry a main-resolved image URL on `app.logoSrc` —
                   * MiniAppLogoAvatar branches between the brand icon and the image.
                   */}
                  <MiniAppLogoAvatar logo={app.logoSrc ?? app.logo} size={16} alt="" />
                  <OverflowTooltip content={displayName} placement="left" asChild>
                    <span className="min-w-0 flex-1 truncate text-left text-foreground text-sm">{displayName}</span>
                  </OverflowTooltip>
                  <span
                    className="flex size-6 shrink-0 items-center justify-center text-foreground-tertiary group-focus-visible:text-foreground"
                    aria-hidden="true">
                    <Icon className="size-3.5" />
                  </span>
                </div>
              )
            }}
          />
        </ScrollArea>
      )}
    </div>
  )
}

export default MiniAppListColumn
