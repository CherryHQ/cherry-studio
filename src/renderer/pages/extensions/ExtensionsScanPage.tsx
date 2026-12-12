import { Check, FolderSearch, Import, Loader2, RefreshCw, TriangleAlert } from 'lucide-react'
import { useCallback, useDeferredValue, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, EmptyState, Spinner } from '@cherrystudio/ui'
import CollapsibleSearchBar from '@renderer/components/CollapsibleSearchBar'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/components/settingsLayoutStyles'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useSystemSkills } from '@renderer/hooks/useSkills'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { SystemSkillCandidate } from '@shared/types/skill'

export function ExtensionsScanPage() {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const { skills, loading, error, importSkill, importing, refresh } = useSystemSkills(true)

  const visibleSkills = useMemo(() => {
    const normalizedQuery = deferredQuery.trim().toLowerCase()
    if (!normalizedQuery) return skills

    return skills.filter((skill) =>
      [skill.name, skill.description, ...skill.placements.map((placement) => placement.sourceName)].some((value) =>
        value?.toLowerCase().includes(normalizedQuery)
      )
    )
  }, [deferredQuery, skills])

  const groups = useMemo(() => {
    const bySource = new Map<string, SystemSkillCandidate[]>()
    for (const skill of visibleSkills) {
      const sourceNames = Array.from(new Set(skill.placements.map((placement) => placement.sourceName).filter(Boolean)))
      const groupTitle = sourceNames.length > 0 ? sourceNames.join(', ') : t('library.system_skill.title')
      const bucket = bySource.get(groupTitle)
      if (bucket) bucket.push(skill)
      else bySource.set(groupTitle, [skill])
    }
    return [...bySource.entries()]
  }, [t, visibleSkills])

  const handleImport = useCallback(
    async (skill: SystemSkillCandidate) => {
      const installed = await importSkill(skill)
      if (installed) toast.success(t('library.system_skill.import_success', { name: skill.name }))
    },
    [importSkill, t]
  )

  return (
    <SettingsContentColumn width="wide">
      <SettingsPageHeader
        title={t('extensions.sources.scan_local_button')}
        help={t('library.system_skill.description')}
        className="mb-5"
        actionLayout="toolbar"
        action={
          <>
            <CollapsibleSearchBar
              onSearch={setQuery}
              value={query}
              placeholder={t('library.system_skill.search_placeholder')}
              tooltip={t('common.search')}
              variant="settings"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5"
              disabled={loading}
              onClick={() => void refresh()}>
              <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden />
              <span>{t('common.refresh')}</span>
            </Button>
          </>
        }
      />

      {loading && skills.length === 0 ? (
        <div className="flex min-h-60 items-center justify-center px-4 text-sm text-foreground-tertiary">
          <Spinner text={t('common.loading')} />
        </div>
      ) : error ? (
        <EmptyState title={t('common.error')} description={error} className="py-16" />
      ) : skills.length === 0 ? (
        <EmptyState
          title={t('library.system_skill.empty_title')}
          description={t('library.system_skill.empty_description')}
          className="py-16"
        />
      ) : groups.length === 0 ? (
        <EmptyState title={t('common.no_results')} className="py-16" />
      ) : (
        groups.map(([groupTitle, items], index) => (
          <SettingGroup
            key={groupTitle}
            variant="plain"
            className={cn(settingsFlatGroupClassName, index === 0 && 'mt-6')}>
            <SettingTitle role="heading" aria-level={2}>
              {groupTitle}
            </SettingTitle>
            <SettingDivider className={settingsFlatDividerClassName} />
            <div role="list" aria-label={groupTitle}>
              {items.map((skill) => {
                const isImporting = importing.has(skill.id)
                const imported = skill.status === 'registered'
                const conflict = skill.status === 'conflict'

                return (
                  <div key={skill.id} role="listitem">
                    <SettingRow className="flex-nowrap gap-4 py-1.5">
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-background-subtle text-muted-foreground">
                          {conflict ? (
                            <TriangleAlert className="size-4 text-warning" aria-hidden />
                          ) : (
                            <FolderSearch className="size-4" aria-hidden />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <SettingRowTitle className="truncate font-medium">{skill.name}</SettingRowTitle>
                          {skill.description && (
                            <p className="mt-0.5 truncate text-xs text-muted-foreground">{skill.description}</p>
                          )}
                          <p className="mt-0.5 truncate font-mono text-xs text-foreground-tertiary">
                            {skill.directoryPath}
                          </p>
                        </div>
                      </div>
                      {conflict ? (
                        <Badge
                          variant="secondary"
                          className="shrink-0 bg-warning-subtle px-2 py-0.5 text-xs font-normal text-warning-subtle-foreground">
                          {t('library.system_skill.conflict')}
                        </Badge>
                      ) : imported ? (
                        <Button type="button" variant="outline" size="sm" disabled className="h-8 shrink-0 gap-1.5">
                          <Check className="size-3.5" aria-hidden />
                          <span>{t('library.system_skill.imported')}</span>
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isImporting}
                          className="h-8 shrink-0 gap-1.5"
                          onClick={() => void handleImport(skill)}>
                          {isImporting ? (
                            <Loader2 className="size-3.5 animate-spin" aria-hidden />
                          ) : (
                            <Import className="size-3.5" aria-hidden />
                          )}
                          <span>{t('library.system_skill.import')}</span>
                        </Button>
                      )}
                    </SettingRow>
                    <SettingDivider className={settingsFlatDividerClassName} />
                  </div>
                )
              })}
            </div>
          </SettingGroup>
        ))
      )}
    </SettingsContentColumn>
  )
}
