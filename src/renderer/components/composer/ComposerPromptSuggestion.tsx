import { useTranslation } from 'react-i18next'

import { Button, Kbd, Switch, Tooltip } from '@cherrystudio/ui'
import { usePreference } from '@renderer/data/hooks/usePreference'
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
  const { t } = useTranslation()
  const [enabled, setEnabled] = usePreference('agent.input.suggestions.enabled')
  const label = t('agent.input.suggestions.label')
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
      <Tooltip content={label} asChild>
        <Switch
          size="xs"
          aria-label={label}
          checked={enabled}
          onCheckedChange={(checked) => void setEnabled(checked)}
          className="opacity-0 group-hover/composer-editor:pointer-events-auto group-hover/composer-editor:opacity-100 focus-visible:opacity-100"
        />
      </Tooltip>
    </div>
  )
}
