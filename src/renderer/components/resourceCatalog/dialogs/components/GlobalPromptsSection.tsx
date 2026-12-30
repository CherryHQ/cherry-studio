import { Globe2 } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, ScrollArea } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'

/**
 * Read-only list of the prompts configured as global, shown on an Assistant or
 * Agent prompt page so inherited instructions are visible where that prompt is
 * edited. Global prompts are managed in Settings › Prompts; this section never
 * binds, unbinds, reorders, edits, or deletes them.
 */
export function GlobalPromptsSection({
  enabled,
  onManageGlobal,
  className
}: {
  enabled: boolean
  onManageGlobal?: () => void
  className?: string
}) {
  const { t } = useTranslation()
  const { data, error, isLoading, refetch } = useQuery('/prompts', {
    enabled,
    query: { visibility: 'global' }
  })
  useDataChange('/prompts', () => {
    if (enabled) void refetch()
  })
  const prompts = useMemo(() => (data ?? []).filter((prompt) => prompt.visibility === 'global'), [data])

  if (!enabled || isLoading) return null

  if (error) {
    return (
      <section aria-label={t('settings.prompts.globalSection')} className={cn('flex min-h-0 flex-col', className)}>
        <SectionHeading onManageGlobal={onManageGlobal} />
        <div className="flex items-center justify-between gap-3 rounded-xl border border-border-subtle px-3.5 py-2">
          <p className="text-muted-foreground text-xs">{t('settings.prompts.errors.loadFailed')}</p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void refetch()}
            className="h-6 shrink-0 px-1.5 text-xs">
            {t('common.retry')}
          </Button>
        </div>
      </section>
    )
  }

  if (prompts.length === 0) return null

  return (
    <section aria-label={t('settings.prompts.globalSection')} className={cn('flex min-h-0 flex-col', className)}>
      <SectionHeading onManageGlobal={onManageGlobal} />
      <ScrollArea className="max-h-64 min-h-0 flex-1 rounded-xl border border-border-subtle">
        <div className="divide-y divide-border-subtle">
          {prompts.map((prompt) => {
            const summary = prompt.content.replace(/\s+/g, ' ').trim()
            return (
              <div key={prompt.id} className="flex min-w-0 items-center gap-2 px-3.5 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm" title={prompt.title}>
                    {prompt.title}
                  </div>
                  {summary ? (
                    <div className="mt-0.5 truncate text-muted-foreground text-xs" title={summary}>
                      {summary}
                    </div>
                  ) : null}
                </div>
                <Badge variant="secondary" className="shrink-0 border-0 font-normal text-muted-foreground">
                  {t('settings.prompts.visibility.global.badge')}
                </Badge>
              </div>
            )
          })}
        </div>
      </ScrollArea>
    </section>
  )
}

function SectionHeading({ onManageGlobal }: { onManageGlobal?: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="mb-1.5 flex shrink-0 items-center justify-between gap-3">
      <div className="px-1 text-muted-foreground text-xs">{t('settings.prompts.globalSection')}</div>
      {onManageGlobal ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onManageGlobal}
          className="h-6 shrink-0 gap-1 px-1.5 text-xs">
          <Globe2 size={12} className="shrink-0" />
          {t('settings.prompts.manageGlobal')}
        </Button>
      ) : null}
    </div>
  )
}
