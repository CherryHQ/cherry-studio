import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Switch } from '@cherrystudio/ui'
import { useMultiplePreferences } from '@data/hooks/usePreference'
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

import { dataSettingsFirstGroupClassName } from './dataSettingsStyles'
const ExportMenuOptions: FC = () => {
  const { t } = useTranslation()
  const { theme } = useTheme()

  const [exportMenuOptions, setExportMenuOptions] = useMultiplePreferences({
    image: 'data.export.menus.image',
    markdown: 'data.export.menus.markdown',
    markdown_reason: 'data.export.menus.markdown_reason',
    markdown_full: 'data.export.menus.markdown_full',
    notion: 'data.export.menus.notion',
    yuque: 'data.export.menus.yuque',
    joplin: 'data.export.menus.joplin',
    obsidian: 'data.export.menus.obsidian',
    siyuan: 'data.export.menus.siyuan',
    docx: 'data.export.menus.docx',
    plain_text: 'data.export.menus.plain_text'
  })

  const handleToggleOption = (option: string, checked: boolean) => {
    void setExportMenuOptions({
      [option]: checked
    })
  }

  return (
    <>
      <SettingsPageHeader className="mb-5" title={t('settings.data.export_menu.title')} />
      <SettingGroup theme={theme} variant="plain" className={dataSettingsFirstGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.data.export_menu.categories.file')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />

        <SettingRow id="setting-data-export-image" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.export_menu.image')}</SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={exportMenuOptions.image}
            onCheckedChange={(checked) => handleToggleOption('image', checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />

        <SettingRow id="setting-data-export-markdown" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.export_menu.markdown')}</SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={exportMenuOptions.markdown}
            onCheckedChange={(checked) => handleToggleOption('markdown', checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />

        <SettingRow>
          <SettingRowTitle>{t('settings.data.export_menu.markdown_reason')}</SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={exportMenuOptions.markdown_reason}
            onCheckedChange={(checked) => handleToggleOption('markdown_reason', checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />

        <SettingRow>
          <SettingRowTitle>{t('settings.data.export_menu.markdown_full')}</SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={exportMenuOptions.markdown_full}
            onCheckedChange={(checked) => handleToggleOption('markdown_full', checked)}
            aria-label={t('settings.data.export_menu.markdown_full')}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />

        <SettingRow id="setting-data-export-docx" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.export_menu.docx')}</SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={exportMenuOptions.docx}
            onCheckedChange={(checked) => handleToggleOption('docx', checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.data.export_menu.categories.apps')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />

        <SettingRow>
          <SettingRowTitle>{t('settings.data.export_menu.notion')}</SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={exportMenuOptions.notion}
            onCheckedChange={(checked) => handleToggleOption('notion', checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />

        <SettingRow>
          <SettingRowTitle>{t('settings.data.export_menu.yuque')}</SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={exportMenuOptions.yuque}
            onCheckedChange={(checked) => handleToggleOption('yuque', checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />

        <SettingRow>
          <SettingRowTitle>{t('settings.data.export_menu.obsidian')}</SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={exportMenuOptions.obsidian}
            onCheckedChange={(checked) => handleToggleOption('obsidian', checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />

        <SettingRow>
          <SettingRowTitle>{t('settings.data.export_menu.joplin')}</SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={exportMenuOptions.joplin}
            onCheckedChange={(checked) => handleToggleOption('joplin', checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />

        <SettingRow>
          <SettingRowTitle>{t('settings.data.export_menu.siyuan')}</SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={exportMenuOptions.siyuan}
            onCheckedChange={(checked) => handleToggleOption('siyuan', checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.data.export_menu.categories.copy')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />

        <SettingRow id="setting-data-export-plain-text" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.export_menu.plain_text')}</SettingRowTitle>
          <Switch
            className="ml-auto"
            checked={exportMenuOptions.plain_text}
            onCheckedChange={(checked) => handleToggleOption('plain_text', checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </>
  )
}

export default ExportMenuOptions
