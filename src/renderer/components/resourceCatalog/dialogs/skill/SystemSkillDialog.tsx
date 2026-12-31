import { Check, FolderSearch, Import, Loader2, TriangleAlert } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Center,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  EmptyState,
  ScrollArea,
  Spinner
} from '@cherrystudio/ui'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { ResourceCatalogSearchInput } from '@renderer/components/resourceCatalog/ResourceCatalogSearchInput'
import { useSystemSkills } from '@renderer/hooks/useSkills'
import { toast } from '@renderer/services/toast'
import type { SystemSkillCandidate } from '@shared/types/skill'

type BaseProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

type Props = BaseProps &
  (
    | { mode: 'manage'; onEnabled?: never; selectedSkillIds?: never }
    | { mode: 'agent-create'; onEnabled: (skillId: string) => void; selectedSkillIds: readonly string[] }
  )

export function SystemSkillDialog({ mode, open, onOpenChange, onEnabled, selectedSkillIds }: Props) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  // The dialog traps focus, so an import failure stays inside it rather than in a window toast.
  const [importFailure, setImportFailure] = useState<{ skill: SystemSkillCandidate; cause: unknown } | null>(null)
  const { skills, loading, error, cause, importSkill, importing } = useSystemSkills(open)
  const loadFailureSummary = t('library.system_skill.load_failed')
  const visibleSkills = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase()
    if (!normalizedQuery) return skills

    return skills.filter((skill) =>
      [skill.name, skill.description].some((value) => value?.toLowerCase().includes(normalizedQuery))
    )
  }, [query, skills])

  const handleImport = useCallback(
    async (skill: SystemSkillCandidate) => {
      setImportFailure(null)
      const installed = await importSkill(skill, { onFailure: (cause) => setImportFailure({ skill, cause }) })
      if (installed) toast.success(t('library.system_skill.import_success', { name: skill.name }))
    },
    [importSkill, t]
  )

  const handleEnable = useCallback(
    (skill: SystemSkillCandidate) => {
      if (mode !== 'agent-create' || !skill.registeredSkillId) return
      onEnabled(skill.registeredSkillId)
      toast.success(t('library.system_skill.enable_success', { name: skill.name }))
    },
    [mode, onEnabled, t]
  )

  const importFailureSummary = importFailure
    ? t('settings.skills.installFailed', {
        name: importFailure.skill.name.trim() || t('settings.skills.source.system')
      })
    : ''

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) setImportFailure(null)
        onOpenChange(nextOpen)
      }}>
      <DialogContent
        closeOnOverlayClick
        size="xl"
        className="flex h-[min(640px,82vh)] flex-col gap-0 overflow-hidden p-0"
        data-testid="system-skill-dialog">
        <div className="shrink-0 border-b border-border-subtle px-5 pt-5 pb-4">
          <DialogHeader className="min-w-0 text-left">
            <DialogTitle>{t('library.system_skill.title')}</DialogTitle>
            <p className="mt-1 text-xs text-muted-foreground">{t('library.system_skill.description')}</p>
          </DialogHeader>
          <ResourceCatalogSearchInput
            autoFocus
            value={query}
            onValueChange={setQuery}
            placeholder={t('library.system_skill.search_placeholder')}
            className="mt-3"
          />
          {importFailure ? (
            <ErrorNotice
              variant="inline"
              title={importFailureSummary}
              className="mt-3"
              onDismiss={() => setImportFailure(null)}
              detail={
                <ErrorDetailAction
                  error={importFailure.cause}
                  message={importFailureSummary}
                  source="skills"
                  operation="skill.import_system"
                  recordId={importFailure.skill.id}
                />
              }
            />
          ) : null}
        </div>

        <div className="flex min-h-0 flex-1 flex-col">
          {loading && skills.length === 0 ? (
            <Center className="min-h-0 flex-1 text-sm text-foreground-tertiary">
              <Spinner text={t('common.loading')} />
            </Center>
          ) : error ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <EmptyState
                title={loadFailureSummary}
                className="min-h-0 flex-1"
                detail={
                  <ErrorDetailAction
                    error={cause ?? error}
                    message={loadFailureSummary}
                    source="skills"
                    operation="skill.discover_system"
                  />
                }
              />
            </div>
          ) : skills.length === 0 ? (
            <EmptyState
              title={t('library.system_skill.empty_title')}
              description={t('library.system_skill.empty_description')}
              className="min-h-0 flex-1"
            />
          ) : visibleSkills.length === 0 ? (
            <EmptyState title={t('common.no_results')} className="min-h-0 flex-1" />
          ) : (
            <ScrollArea
              type="auto"
              className="min-h-0 flex-1"
              viewportProps={{ role: 'list' }}
              contentProps={{ className: 'px-5 py-1' }}>
              {visibleSkills.map((skill) => (
                <SystemSkillRow
                  key={skill.id}
                  skill={skill}
                  mode={mode}
                  importing={importing.has(skill.id)}
                  selected={Boolean(skill.registeredSkillId && selectedSkillIds?.includes(skill.registeredSkillId))}
                  onImport={() => void handleImport(skill)}
                  onEnable={() => handleEnable(skill)}
                />
              ))}
            </ScrollArea>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function SystemSkillRow({
  skill,
  mode,
  importing,
  selected,
  onImport,
  onEnable
}: {
  skill: SystemSkillCandidate
  mode: 'manage' | 'agent-create'
  importing: boolean
  selected: boolean
  onImport: () => void
  onEnable: () => void
}) {
  const { t } = useTranslation()
  const placementNames = Array.from(new Set(skill.placements.map((placement) => placement.sourceName))).join(', ')
  const imported = skill.status === 'registered'
  const enabled = mode === 'agent-create' && selected
  const disabled = importing || skill.status === 'conflict' || (mode === 'manage' ? imported : enabled)
  const buttonLabel =
    skill.status === 'conflict'
      ? t('library.system_skill.conflict')
      : skill.status === 'available'
        ? t('library.system_skill.import')
        : mode === 'manage'
          ? t('library.system_skill.imported')
          : enabled
            ? t('library.system_skill.enabled')
            : t('library.action.enable')
  const onClick = skill.status === 'available' ? onImport : onEnable

  return (
    <div
      role="listitem"
      className="flex min-h-20 items-center gap-4 border-b border-border-subtle px-2 py-3 last:border-b-0">
      <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-secondary text-foreground-tertiary">
        {skill.status === 'conflict' ? <TriangleAlert className="size-4" /> : <FolderSearch className="size-4" />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-[13px] font-medium text-foreground">{skill.name}</span>
          <span className="shrink-0 text-xs text-foreground-tertiary">{placementNames}</span>
        </div>
        {skill.description ? (
          <p className="mt-0.5 truncate text-xs text-muted-foreground">{skill.description}</p>
        ) : null}
        <p className="mt-1 truncate font-mono text-[11px] text-foreground-tertiary">{skill.directoryPath}</p>
      </div>
      <Button variant="outline" size="sm" disabled={disabled} onClick={onClick} className="shrink-0">
        {importing ? (
          <Loader2 className="size-3 animate-spin" />
        ) : imported || enabled ? (
          <Check className="size-3" />
        ) : (
          <Import className="size-3" />
        )}
        {buttonLabel}
      </Button>
    </div>
  )
}
