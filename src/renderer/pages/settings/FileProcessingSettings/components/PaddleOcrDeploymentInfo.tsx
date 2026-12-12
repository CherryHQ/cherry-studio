import { ArrowUpRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { SettingDivider, SettingHelpLink, SettingHelpText, SettingRow } from '@renderer/components/SettingsPrimitives'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'

export const PADDLEOCR_DEPLOYMENT_URL = 'https://github.com/PaddlePaddle/PaddleOCR'

export function PaddleOcrDeploymentInfo() {
  const { t } = useTranslation()

  return (
    <>
      <SettingRow className="justify-start gap-x-1.5 gap-y-1">
        <SettingHelpText className="text-xs leading-relaxed">
          {t('settings.tool.file_processing.processors.paddleocr.deployment.description')}
        </SettingHelpText>
        <SettingHelpLink
          href={PADDLEOCR_DEPLOYMENT_URL}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-xs">
          {t('settings.tool.file_processing.processors.paddleocr.deployment.docs')}
          <ArrowUpRight size={10} />
        </SettingHelpLink>
      </SettingRow>
      <SettingDivider className={settingsFlatDividerClassName} />
    </>
  )
}
