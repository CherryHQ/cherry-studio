import { useTranslation } from 'react-i18next'
import { gt, valid } from 'semver'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@cherrystudio/ui'
import { ReleaseNotes } from '@renderer/components/ReleaseNotes'
import type { PluginChangelogEntry } from '@shared/ipc/schemas/plugin'

const DISALLOWED_CHANGELOG_ELEMENTS = ['img'] as const

export function PluginChangelogPreview({
  entries,
  installedVersion,
  compact = false
}: {
  entries: readonly PluginChangelogEntry[]
  installedVersion?: string
  compact?: boolean
}) {
  const { t } = useTranslation()
  if (entries.length === 0) return null

  const hasValidInstalled = Boolean(installedVersion && valid(installedVersion))
  const newerEntries = hasValidInstalled
    ? entries.filter((entry) => valid(entry.version) && gt(entry.version, installedVersion!))
    : []
  const visibleEntries = compact && newerEntries.length > 0 ? newerEntries : compact ? entries.slice(0, 1) : entries
  const defaultExpanded =
    newerEntries.length > 0 ? newerEntries.slice(0, 3).map((entry) => entry.version) : [visibleEntries[0].version]

  return (
    <section className="space-y-2 text-sm">
      <h3 className="font-medium">{t('settings.about.releases.title')}</h3>
      {compact && visibleEntries.length === 1 ? (
        <div className="rounded-lg border border-border-subtle bg-background-subtle/50 px-3 py-2.5">
          <p className="mb-1 text-xs font-medium text-muted-foreground tabular-nums">v{visibleEntries[0].version}</p>
          <ReleaseNotes
            className="max-w-full min-w-0 [overflow-wrap:anywhere] break-words"
            content={visibleEntries[0].notes}
            disallowedElements={DISALLOWED_CHANGELOG_ELEMENTS}
          />
        </div>
      ) : (
        <Accordion type="multiple" defaultValue={defaultExpanded} className="min-w-0">
          {visibleEntries.map((entry) => (
            <AccordionItem key={entry.version} value={entry.version} className="min-w-0 border-border-subtle">
              <AccordionTrigger className="py-2 text-xs font-medium tabular-nums">
                <span className="flex items-center gap-2">
                  <span>v{entry.version}</span>
                  {installedVersion === entry.version && (
                    <span className="font-normal text-muted-foreground">{t('update.history.current')}</span>
                  )}
                </span>
              </AccordionTrigger>
              <AccordionContent className="pb-3">
                <ReleaseNotes
                  className="max-w-full min-w-0 [overflow-wrap:anywhere] break-words"
                  content={entry.notes}
                  disallowedElements={DISALLOWED_CHANGELOG_ELEMENTS}
                />
              </AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
      )}
    </section>
  )
}
