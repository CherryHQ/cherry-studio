import { useTranslation } from 'react-i18next'

import { Badge } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

const SOURCE_LABEL_KEYS: Record<string, string> = {
  builtin: 'settings.skills.source.builtin',
  local: 'settings.skills.source.local',
  marketplace: 'settings.skills.source.marketplace',
  plugin: 'settings.skills.source.plugin',
  system: 'settings.skills.source.system',
  zip: 'settings.skills.source.zip'
}

export function SkillSourceBadge({
  source,
  className
}: {
  source: string
  // Kept for caller/test compatibility even though only the category label is rendered.
  sourceUrl?: string | null
  className?: string
}) {
  const { t } = useTranslation()
  const labelKey = SOURCE_LABEL_KEYS[source]
  const label = labelKey ? t(labelKey) : source

  return (
    <Badge
      variant="secondary"
      className={cn(
        'shrink-0 border-0 bg-secondary px-1.5 py-px font-normal text-muted-foreground text-xs',
        className
      )}>
      {label}
    </Badge>
  )
}
