import { FolderSearch, Import, Search, Zap } from 'lucide-react'
import type { ReactNode } from 'react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { InstalledSkill } from '@shared/data/types/agent'

import { CapabilityIconTile, type CapabilityItem, CapabilityList } from '../components/CapabilityList'
import { ImportSkillDialog } from './ImportSkillDialog'
import { SkillMarketplaceDialog } from './SkillMarketplaceDialog'
import { SystemSkillDialog } from './SystemSkillDialog'

type SkillCatalogPickerProps = {
  mode: 'create' | 'edit'
  skills: InstalledSkill[]
  loading: boolean
  selectedIds: readonly string[]
  onSelectedIdsChange: (ids: string[]) => void
  emptyLabel: ReactNode
  portalContainer: HTMLElement | null
  disabled?: boolean
}

const skillIcon = (
  <CapabilityIconTile>
    <Zap size={13} strokeWidth={1.6} />
  </CapabilityIconTile>
)

/**
 * Built-in skills belong to built-in plugins and are controlled by their plugin
 * component switch in Extensions, so the per-Agent picker lists only skills the
 * user can assign to this Agent.
 */
export function SkillCatalogPicker({
  mode,
  skills,
  loading,
  selectedIds,
  onSelectedIdsChange,
  emptyLabel,
  portalContainer,
  disabled = false
}: SkillCatalogPickerProps) {
  const { t } = useTranslation()
  const [marketplaceOpen, setMarketplaceOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [systemSkillOpen, setSystemSkillOpen] = useState(false)
  const availableSkills = useMemo(
    () => skills.filter((skill) => skill.isGlobalEnabled && skill.source !== 'builtin'),
    [skills]
  )
  const hasBuiltinSkills = useMemo(() => skills.some((skill) => skill.source === 'builtin'), [skills])

  const items = useMemo<CapabilityItem[]>(
    () =>
      availableSkills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        icon: skillIcon
      })),
    [availableSkills]
  )
  const changeSelection = (ids: string[]) => {
    if (mode === 'edit') return onSelectedIdsChange(ids)
    const selectable = new Set(items.map((item) => item.id))
    onSelectedIdsChange(ids.filter((id) => selectable.has(id)))
  }

  return (
    <CapabilityList
      items={items}
      selectedIds={selectedIds}
      onSelectedIdsChange={changeSelection}
      searchPlaceholder={t('library.config.dialogs.create.capability.search')}
      addLabel={t('library.skill_add.add')}
      addActions={[
        {
          id: 'online',
          label: t('library.skill_add.online_search'),
          icon: <Search />,
          onSelect: () => setMarketplaceOpen(true)
        },
        {
          id: 'import',
          label: t('library.skill_add.local_import'),
          icon: <Import />,
          onSelect: () => setImportOpen(true)
        },
        {
          id: 'system',
          label: t('library.skill_add.system_search'),
          icon: <FolderSearch />,
          onSelect: () => setSystemSkillOpen(true)
        }
      ]}
      emptyLabel={
        hasBuiltinSkills && items.length === 0
          ? t('library.config.agent.section.tools.skills_no_selectable')
          : emptyLabel
      }
      portalContainer={portalContainer}
      loading={loading}
      disabled={disabled}>
      {hasBuiltinSkills ? (
        <p className="px-2.5 text-muted-foreground text-xs">
          {t('library.config.agent.section.tools.skills_builtin_managed')}
        </p>
      ) : null}
      <SkillMarketplaceDialog open={marketplaceOpen} onOpenChange={setMarketplaceOpen} />
      <ImportSkillDialog open={importOpen} onOpenChange={setImportOpen} />
      <SystemSkillDialog
        mode="agent-create"
        open={systemSkillOpen}
        onOpenChange={setSystemSkillOpen}
        selectedSkillIds={selectedIds}
        onEnabled={(skillId) => onSelectedIdsChange(Array.from(new Set([...selectedIds, skillId])))}
      />
    </CapabilityList>
  )
}
