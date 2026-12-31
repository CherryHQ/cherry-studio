import { type UseFormReturn, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { SkillCatalogPicker } from '@renderer/components/resourceCatalog/dialogs/skill'
import { useInstalledSkills, useReconcileSkillsOnOpen } from '@renderer/hooks/useSkills'
import { filterWizardSkillsForAgent } from '@renderer/utils/resourceCatalog'

import type { ResourceCreateWizardFormValues } from '../types'

type CapabilityStepProps = {
  form: UseFormReturn<ResourceCreateWizardFormValues>
  portalContainer: HTMLElement | null
}

/**
 * Step 3 (agent): pick the skills this agent can use. The global skill library
 * supports local filtering, online registry search, and local import. Selections
 * are stored as `skillIds`; the wizard stays mounted while installing, so form
 * data is preserved while the shared `/skills` cache updates.
 *
 * Builtin skills are shown pre-checked and locked (not part of `skillIds`)
 * since the server always enables them for new agents regardless of what's
 * submitted here — this keeps the picker truthful about what will exist after
 * creation instead of showing a togglable state that submit would ignore.
 */
export function CapabilityStep({ form, portalContainer }: CapabilityStepProps) {
  const { t } = useTranslation()
  const [skillIds, agentType, disabledTools, localPresetId, localBrowserControl] = useWatch({
    control: form.control,
    name: ['skillIds', 'agentType', 'disabledTools', 'localPresetId', 'localBrowserControl']
  })
  useReconcileSkillsOnOpen(true)
  const { skills, loading } = useInstalledSkills()
  const visibleSkills = filterWizardSkillsForAgent(
    skills,
    agentType,
    disabledTools ?? [],
    agentType === 'local' ? { presetId: localPresetId, browserControl: localBrowserControl } : null
  )

  return (
    <div className="flex flex-col gap-3">
      {agentType === 'local' ? (
        <div className="rounded-lg border border-border-subtle bg-muted/40 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          {t('library.config.dialogs.create.local.skills_inherit_hint')}
        </div>
      ) : null}
      <SkillCatalogPicker
        mode="create"
        skills={visibleSkills}
        loading={loading}
        selectedIds={skillIds}
        onSelectedIdsChange={(ids) => form.setValue('skillIds', ids, { shouldDirty: true })}
        emptyLabel={t('library.config.dialogs.create.capability.no_skills')}
        portalContainer={portalContainer}
        lockBuiltin={agentType !== 'local'}
      />
    </div>
  )
}
