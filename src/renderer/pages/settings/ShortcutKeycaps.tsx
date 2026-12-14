import { Kbd } from '@cherrystudio/ui'
import { isMac } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import { formatKeyDisplay, type ShortcutBinding } from '@shared/utils/shortcut'

export function ShortcutKeycaps({ binding, hasConflict }: { binding: ShortcutBinding; hasConflict?: boolean }) {
  return binding.map((key) => (
    <Kbd
      key={key}
      className={cn(
        'min-w-6 rounded-md border border-border-subtle bg-card px-1.5 py-0.75 text-xs text-card-foreground shadow-none',
        hasConflict && 'border-error-border text-error'
      )}>
      {formatKeyDisplay(key, isMac)}
    </Kbd>
  ))
}
