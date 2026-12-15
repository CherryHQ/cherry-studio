import { AudioLines } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Badge, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'

import type { ModelTagProps } from './ModelTag'

export function RealtimeTag({
  size = 12,
  showTooltip,
  showLabel,
  inactive,
  disabled,
  className,
  onClick,
  onContextMenu,
  style,
  'aria-pressed': pressed
}: Omit<ModelTagProps, 'tag'>) {
  const { t } = useTranslation()
  const label = t('models.type.realtime')
  const contents = (
    <>
      <AudioLines size={size} aria-hidden />
      <span className={showLabel ? undefined : 'sr-only'}>{label}</span>
    </>
  )
  const badge = (
    <Badge
      asChild={!!onClick}
      className={cn(
        'border-transparent px-1.5 motion-reduce:transition-none',
        !inactive && 'bg-info-subtle text-info-subtle-foreground',
        onClick &&
          'cursor-pointer hover:bg-accent focus-visible:bg-accent focus-visible:outline-hidden disabled:cursor-not-allowed',
        className
      )}
      onContextMenu={onContextMenu}
      style={style}>
      {onClick ? (
        <button type="button" onClick={onClick} disabled={disabled} aria-pressed={pressed}>
          {contents}
        </button>
      ) : (
        contents
      )}
    </Badge>
  )
  return showTooltip ? <Tooltip content={t('models.type.realtime_tooltip')}>{badge}</Tooltip> : badge
}
