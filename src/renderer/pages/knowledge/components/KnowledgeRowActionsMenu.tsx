import { MoreHorizontal } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { type MenuAction, CommandPopupMenu } from '@renderer/components/command'

interface KnowledgeRowActionsMenuProps {
  resourceId: string
  /** Same item model the row's right-click menu uses, so both entry points stay in sync. */
  items: readonly MenuAction[]
  className?: string
}

/**
 * Hover-revealed "more" button that opens the row's action menu on click — sharing the exact
 * item model as the row's right-click menu. Used by both the knowledge-base navigator rows and
 * the data-source item rows. The host row must set `group/row` for the reveal-on-hover to work.
 */
const KnowledgeRowActionsMenu = ({ items, className, resourceId }: KnowledgeRowActionsMenuProps) => {
  const { t } = useTranslation()

  return (
    <CommandPopupMenu
      location="resource.context"
      target={{ resourceId }}
      contributions={items}
      align="end"
      side="bottom">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={t('common.more')}
        // Keep the click from also activating the row (select base / open source / drill in).
        onClick={(event) => event.stopPropagation()}
        className={cn(
          'size-6 rounded-md text-muted-foreground opacity-0 transition-[opacity,color,background-color] group-hover/row:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100 data-[state=open]:bg-muted data-[state=open]:text-foreground data-[state=open]:opacity-100',
          className
        )}>
        <MoreHorizontal className="size-3.5" />
      </Button>
    </CommandPopupMenu>
  )
}

export default KnowledgeRowActionsMenu
