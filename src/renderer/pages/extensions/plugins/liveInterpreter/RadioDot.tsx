import { cn } from '@renderer/utils/style'

/** Shows whether an option is chosen, in both themes. Its hidden input and this dot share a label of class `group`. */
export function RadioDot({ className }: { readonly className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-full border border-muted-foreground/50 group-has-checked:border-foreground',
        className
      )}>
      <span className="size-2 rounded-full bg-foreground opacity-0 group-has-checked:opacity-100" />
    </span>
  )
}
