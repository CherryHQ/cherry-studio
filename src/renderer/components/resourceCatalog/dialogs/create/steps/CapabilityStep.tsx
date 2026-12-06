import type { UseFormReturn } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { SkillCatalogPicker } from '@renderer/components/resourceCatalog/dialogs/skill'
import { useInstalledSkills, useReconcileSkillsOnOpen } from '@renderer/hooks/useSkills'
import { getCreateAgentSkillIds } from '@shared/ai/agentCreateCommand'

import type { ResourceCreateWizardFormValues } from '../types'

type CapabilityStepProps = {
  form: UseFormReturn<ResourceCreateWizardFormValues>
  portalContainer: HTMLElement | null
}

export function CapabilityStep({ form, portalContainer }: CapabilityStepProps) {
  const { t } = useTranslation()
  const skillIds = form.watch('skillIds')
  const disabledSkillIds = form.watch('disabledSkillIds')
  useReconcileSkillsOnOpen(true)
  const { skills, loading } = useInstalledSkills()

  const changeSelection = (ids: string[]) => {
    const selected = new Set(ids)
    const disabled = new Set(disabledSkillIds)
    for (const skill of skills) {
      if (skill.source !== 'builtin' || !skill.isGlobalEnabled) continue
      if (selected.has(skill.id)) disabled.delete(skill.id)
      else disabled.add(skill.id)
      selected.delete(skill.id)
    }
    form.setValue('skillIds', [...selected], { shouldDirty: true })
    form.setValue('disabledSkillIds', [...disabled], { shouldDirty: true })
  }

  return (
    <SkillCatalogPicker
      mode="create"
      skills={skills}
      loading={loading}
      selectedIds={getCreateAgentSkillIds(skills, { skillIds, disabledSkillIds })}
      onSelectedIdsChange={changeSelection}
      emptyLabel={t('library.config.dialogs.create.capability.no_skills')}
      portalContainer={portalContainer}
    />
  )
}
