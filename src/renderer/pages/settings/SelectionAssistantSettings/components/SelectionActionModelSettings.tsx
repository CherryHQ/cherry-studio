import { useNavigate } from '@tanstack/react-router'
import type { FC } from 'react'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import { HelpTooltip } from '@cherrystudio/ui'
import { ModelSettingsNavigation } from '@renderer/components/ModelSettingsNavigation'
import { SettingDivider, SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { useDefaultModel } from '@renderer/hooks/useModel'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import type { Model } from '@shared/data/types/model'

interface ModelNavigationRowProps {
  description: string
  model: Model | undefined
  onNavigate: () => void
  title: string
}

const ModelNavigationRow: FC<ModelNavigationRowProps> = ({ description, model, onNavigate, title }) => {
  const titleId = useId()

  return (
    <SettingRow role="group" aria-labelledby={titleId} className="[&_button]:min-h-8">
      <div className="min-w-0 flex-1">
        <SettingRowTitle className="flex items-center gap-1.5">
          <span id={titleId}>{title}</span> <HelpTooltip content={description} />
        </SettingRowTitle>
      </div>
      <div className="ml-auto min-w-0">
        <ModelSettingsNavigation model={model} onNavigate={onNavigate} />
      </div>
    </SettingRow>
  )
}

const SelectionActionModelSettings: FC = () => {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { defaultModel, translateModel } = useDefaultModel()

  return (
    <>
      <ModelNavigationRow
        title={t('settings.models.default_assistant_model')}
        description={t('selection.settings.actions.models.default_description')}
        model={defaultModel}
        onNavigate={() => void navigate({ to: '/settings/model', search: { focus: 'default' } })}
      />
      <SettingDivider className={settingsFlatDividerClassName} />
      <ModelNavigationRow
        title={t('settings.models.translate_model')}
        description={t('selection.settings.actions.models.translate_description')}
        model={translateModel}
        onNavigate={() => void navigate({ to: '/settings/model', search: { focus: 'translate' } })}
      />
      <SettingDivider className={settingsFlatDividerClassName} />
    </>
  )
}

export default SelectionActionModelSettings
