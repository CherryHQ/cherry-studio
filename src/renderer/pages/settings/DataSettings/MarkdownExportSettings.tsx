import { FolderOpen } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, HelpTooltip, Input, RowFlex, Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import { cn } from '@renderer/utils/style'

import {
  dataSettingsFieldActionsClassName,
  dataSettingsFirstGroupClassName,
  dataSettingsInlineInputClassName
} from './dataSettingsStyles'

const MarkdownExportSettings: FC = () => {
  const { t } = useTranslation()
  const { theme } = useTheme()

  const [markdownExportPath, setmarkdownExportPath] = usePreference('data.export.markdown.path')
  const [forceDollarMathInMarkdown, setForceDollarMathInMarkdown] = usePreference(
    'data.export.markdown.force_dollar_math'
  )
  const [useTopicNamingForMessageTitle, setUseTopicNamingForMessageTitle] = usePreference(
    'data.export.markdown.use_topic_naming_for_message_title'
  )
  const [showModelNameInExport, setShowModelNameInMarkdown] = usePreference('data.export.markdown.show_model_name')
  const [showModelProviderInMarkdown, setShowModelProviderInMarkdown] = usePreference(
    'data.export.markdown.show_model_provider'
  )
  const [excludeCitationsInExport, setExcludeCitationsInExport] = usePreference(
    'data.export.markdown.exclude_citations'
  )
  const [standardizeCitationsInExport, setStandardizeCitationsInExport] = usePreference(
    'data.export.markdown.standardize_citations'
  )

  const handleSelectFolder = async () => {
    const path = await ipcApi.request('file.select_folder', {})
    if (path) {
      void setmarkdownExportPath(path)
    }
  }

  const handleClearPath = () => {
    void setmarkdownExportPath(null)
  }

  const handleToggleForceDollarMath = (checked: boolean) => {
    void setForceDollarMathInMarkdown(checked)
  }

  const handleToggleTopicNaming = (checked: boolean) => {
    void setUseTopicNamingForMessageTitle(checked)
  }

  const handleToggleShowModelName = (checked: boolean) => {
    void setShowModelNameInMarkdown(checked)
  }

  const handleToggleShowModelProvider = (checked: boolean) => {
    void setShowModelProviderInMarkdown(checked)
  }

  const handleToggleExcludeCitations = (checked: boolean) => {
    void setExcludeCitationsInExport(checked)
  }

  const handleToggleStandardizeCitations = (checked: boolean) => {
    void setStandardizeCitationsInExport(checked)
  }

  return (
    <>
      <SettingsPageHeader className="mb-5" title={t('settings.data.markdown_export.title')} />
      <SettingGroup theme={theme} variant="plain" className={dataSettingsFirstGroupClassName}>
        <SettingRow id="setting-data-markdown-export-path" className="scroll-mt-6">
          <SettingRowTitle className="flex items-center gap-1.5">
            {t('settings.data.markdown_export.path')} <HelpTooltip content={t('settings.data.markdown_export.help')} />
          </SettingRowTitle>
          <RowFlex className={dataSettingsFieldActionsClassName}>
            <Input
              aria-label={t('settings.data.markdown_export.path')}
              value={markdownExportPath || ''}
              readOnly
              placeholder={t('settings.data.markdown_export.path_placeholder')}
              className={dataSettingsInlineInputClassName}
            />
            <Button onClick={handleSelectFolder} variant="outline" className="h-8">
              <FolderOpen size={14} />
              {t('settings.data.markdown_export.select')}
            </Button>
            <Button onClick={handleClearPath} disabled={!markdownExportPath} variant="outline" className="h-8">
              {t('common.clear')}
            </Button>
          </RowFlex>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className="flex items-center gap-1.5">
            {t('settings.data.markdown_export.force_dollar_math.title')}{' '}
            <HelpTooltip content={t('settings.data.markdown_export.force_dollar_math.help')} />
          </SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={forceDollarMathInMarkdown}
            onCheckedChange={handleToggleForceDollarMath}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-markdown-export-topic-naming" className="scroll-mt-6">
          <SettingRowTitle className="flex-1 flex-nowrap">
            <span>{t('settings.data.message_title.use_topic_naming.title')}</span>
            <HelpTooltip content={t('settings.data.message_title.use_topic_naming.help')} />
          </SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={useTopicNamingForMessageTitle}
            onCheckedChange={handleToggleTopicNaming}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-markdown-export-model-name" className="scroll-mt-6">
          <SettingRowTitle className="flex items-center gap-1.5">
            {t('settings.data.markdown_export.show_model_name.title')}{' '}
            <HelpTooltip content={t('settings.data.markdown_export.show_model_name.help')} />
          </SettingRowTitle>
          <Switch className="ml-auto" checked={showModelNameInExport} onCheckedChange={handleToggleShowModelName} />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-markdown-export-model-provider" className="scroll-mt-6">
          <SettingRowTitle className="flex items-center gap-1.5">
            {t('settings.data.markdown_export.show_model_provider.title')}{' '}
            <HelpTooltip content={t('settings.data.markdown_export.show_model_provider.help')} />
          </SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={showModelProviderInMarkdown}
            onCheckedChange={handleToggleShowModelProvider}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className="flex items-center gap-1.5">
            {t('settings.data.markdown_export.exclude_citations.title')}{' '}
            <HelpTooltip content={t('settings.data.markdown_export.exclude_citations.help')} />
          </SettingRowTitle>
          <Switch
            className="ml-auto"
            aria-label={t('settings.data.markdown_export.exclude_citations.title')}
            checked={excludeCitationsInExport}
            onCheckedChange={handleToggleExcludeCitations}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-data-markdown-export-citations" className="scroll-mt-6">
          <SettingRowTitle className={cn(excludeCitationsInExport && 'text-foreground-disabled')}>
            {t('settings.data.markdown_export.standardize_citations.title')}{' '}
            <HelpTooltip content={t('settings.data.markdown_export.standardize_citations.help')} />
          </SettingRowTitle>
          <Switch
            className="ml-auto"
            aria-label={t('settings.data.markdown_export.standardize_citations.title')}
            checked={standardizeCitationsInExport}
            disabled={excludeCitationsInExport}
            onCheckedChange={handleToggleStandardizeCitations}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </>
  )
}

export default MarkdownExportSettings
