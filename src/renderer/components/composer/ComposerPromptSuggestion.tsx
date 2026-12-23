import { Button, Kbd } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

export function ComposerPromptSuggestion({
  text,
  fontSize,
  compact = false,
  onAccept
}: {
  text: string
  fontSize: number
  compact?: boolean
  onAccept: () => void
}) {
  return (
    <div
      className={cn(
        'pointer-events-none absolute inset-x-0 flex min-w-0 items-center gap-2 text-muted-foreground',
        compact ? 'inset-y-0' : 'top-0'
      )}
      style={{ padding: compact ? undefined : '6px 15px 0', fontSize, lineHeight: 1.4 }}>
      <span className="min-w-0 truncate">{text}</span>
      <Button
        type="button"
        variant="ghost"
        className="pointer-events-auto min-h-0 shrink-0 p-0 text-inherit"
        style={{ height: fontSize * 1.4 }}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onAccept}>
        <Kbd className="bg-muted py-0 text-muted-foreground">Tab</Kbd>
      </Button>
    </div>
  )
}
