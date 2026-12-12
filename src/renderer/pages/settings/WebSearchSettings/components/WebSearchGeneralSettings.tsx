import type { FC } from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@cherrystudio/ui'
import { SettingDivider } from '@renderer/components/SettingsPrimitives'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'

import BasicSettings from './BasicSettings'
import BlacklistSettings from './BlacklistSettings'

export const WebSearchGeneralSettings: FC = () => {
  const { t } = useTranslation()
  const [advancedSettingsOpen, setAdvancedSettingsOpen] = useState(false)

  return (
    <>
      <Accordion
        type="single"
        collapsible
        value={advancedSettingsOpen ? 'advanced' : ''}
        onValueChange={(value) => setAdvancedSettingsOpen(value === 'advanced')}>
        <AccordionItem value="advanced" className="border-0 first:border-t-0">
          <AccordionTrigger className="min-h-8 cursor-pointer rounded-md py-0 font-medium focus-visible:bg-transparent focus-visible:ring-1 focus-visible:ring-ring/50 focus-visible:ring-inset">
            {t('settings.tool.websearch.search_result_settings')}
          </AccordionTrigger>
          <AccordionContent forceMount hidden={!advancedSettingsOpen} className="py-0">
            <SettingDivider className={settingsFlatDividerClassName} />
            <BasicSettings />
            <SettingDivider className={settingsFlatDividerClassName} />
            <BlacklistSettings />
          </AccordionContent>
        </AccordionItem>
      </Accordion>
      <SettingDivider className={settingsFlatDividerClassName} />
    </>
  )
}
