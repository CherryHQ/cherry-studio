import type { FC, PropsWithChildren, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Avatar, AvatarImage, Button, HelpTooltip } from '@cherrystudio/ui'
import workbuddyIcon from '@renderer/assets/images/apps/workbuddy.png'
import { CliIcon } from '@renderer/components/icons/CliIcon'
import { AgentImportPopup } from '@renderer/components/popups/AgentImportPopup'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useTheme } from '@renderer/hooks/useTheme'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/pages/settings/settingsStyles'
import { openExternalWebsite } from '@renderer/services/website'
import { cn } from '@renderer/utils/style'
import { CodeCli } from '@shared/types/codeCli'

import { dataSettingsFirstGroupClassName } from './dataSettingsStyles'
import ImportPopup from './ImportPopup'
import LocalHistoryImportPopup from './LocalHistoryImportPopup'

function HistoryImportTitle({ icon, children, disabled }: PropsWithChildren<{ icon: ReactNode; disabled?: boolean }>) {
  return (
    <SettingRowTitle className={cn('gap-2', disabled && 'text-foreground-disabled')}>
      <Avatar aria-hidden="true" className="size-7 rounded-[32%] bg-muted ring-1 ring-border">
        {icon}
      </Avatar>
      {children}
    </SettingRowTitle>
  )
}

const ImportMenuOptions: FC = () => {
  const { t } = useTranslation()
  const { theme } = useTheme()
  return (
    <>
      <SettingsPageHeader className="mb-5" title={t('settings.data.import_settings.title')} />
      <SettingGroup theme={theme} variant="plain" className={dataSettingsFirstGroupClassName}>
        <SettingRow id="setting-data-import-deepseek" className="scroll-mt-6">
          <SettingRowTitle className="gap-1.5">
            {t('agent.import.title')}
            <HelpTooltip
              ariaLabel={t('agent.import.guide')}
              content={t('agent.import.guide_description')}
              placement="right"
              onClick={() => void openExternalWebsite('https://chat.deepseek.com/')}
            />
          </SettingRowTitle>
          <Button className="ml-auto h-8" variant="outline" onClick={() => AgentImportPopup.show({})}>
            {t('settings.data.import_settings.button')}
          </Button>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-import-chatgpt" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.import_settings.chatgpt')}</SettingRowTitle>
          <Button className="ml-auto h-8" onClick={() => ImportPopup.show({ source: 'chatgpt' })} variant="outline">
            {t('settings.data.import_settings.button')}
          </Button>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-import-claude" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.import_settings.claude')}</SettingRowTitle>
          <Button className="ml-auto h-8" onClick={() => ImportPopup.show({ source: 'claude' })} variant="outline">
            {t('settings.data.import_settings.button')}
          </Button>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('history_import.title')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-import-local-claude-code" className="scroll-mt-6">
          <HistoryImportTitle icon={<CliIcon id={CodeCli.CLAUDE_CODE} />}>
            {t('history_import.source.claude_code')}
          </HistoryImportTitle>
          <Button
            className="ml-auto h-8"
            variant="outline"
            onClick={() => void LocalHistoryImportPopup.show({ source: 'claude-code' })}>
            {t('history_import.start')}
          </Button>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-import-local-codex" className="scroll-mt-6">
          <HistoryImportTitle icon={<CliIcon id={CodeCli.OPENAI_CODEX} />}>
            {t('history_import.source.codex')}
          </HistoryImportTitle>
          <Button
            className="ml-auto h-8"
            variant="outline"
            onClick={() => void LocalHistoryImportPopup.show({ source: 'codex' })}>
            {t('history_import.start')}
          </Button>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-import-local-opencode" className="scroll-mt-6">
          <HistoryImportTitle icon={<CliIcon id={CodeCli.OPEN_CODE} />}>
            {t('history_import.source.opencode')}
          </HistoryImportTitle>
          <Button
            className="ml-auto h-8"
            variant="outline"
            onClick={() => void LocalHistoryImportPopup.show({ source: 'opencode' })}>
            {t('history_import.start')}
          </Button>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-import-local-workbuddy" className="scroll-mt-6">
          <HistoryImportTitle
            icon={<AvatarImage src={workbuddyIcon} alt="" className="scale-125" />}
            disabled={!import.meta.env.DEV}>
            {t('history_import.source.workbuddy')}
          </HistoryImportTitle>
          <Button
            className="ml-auto h-8"
            variant="outline"
            disabled={!import.meta.env.DEV}
            title={!import.meta.env.DEV ? t('history_import.source_pending') : undefined}
            onClick={() => void LocalHistoryImportPopup.show({ source: 'workbuddy' })}>
            {t('history_import.start')}
          </Button>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-import-local-dsh" className="scroll-mt-6">
          <HistoryImportTitle icon={<CliIcon id={CodeCli.DEEPSEEK_HARNESS} />} disabled={!import.meta.env.DEV}>
            {t('code.cli_tools.deepseek_harness')}
          </HistoryImportTitle>
          <Button
            className="ml-auto h-8"
            variant="outline"
            disabled={!import.meta.env.DEV}
            title={!import.meta.env.DEV ? t('history_import.source_pending') : undefined}
            onClick={() => void LocalHistoryImportPopup.show({ source: 'dsh' })}>
            {t('history_import.start')}
          </Button>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </>
  )
}

export default ImportMenuOptions
