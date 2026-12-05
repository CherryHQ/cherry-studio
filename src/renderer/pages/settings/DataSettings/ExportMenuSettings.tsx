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
  SettingSubtitle
} from '@renderer/components/SettingsPrimitives'
import { useTheme } from '@renderer/hooks/useTheme'
const ExportMenuOptions: FC = () => {
  const { t } = useTranslation()
  const { theme } = useTheme()

  const [exportMenuOptions, setExportMenuOptions] = useMultiplePreferences({
    image: 'data.export.menus.image',
    markdown: 'data.export.menus.markdown',
    markdown_reason: 'data.export.menus.markdown_reason',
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
      <SettingsPageHeader title={t('settings.data.export_menu.title')} />
      <SettingGroup theme={theme}>
        <SettingSubtitle className="pb-1">{t('settings.data.export_menu.categories.file')}</SettingSubtitle>
        <SettingDivider />

        <SettingRow id="setting-data-export-image" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.export_menu.image')}</SettingRowTitle>
          <Switch
            checked={exportMenuOptions.image}
            onCheckedChange={(checked) => handleToggleOption('image', checked)}
          />
        </SettingRow>
        <SettingDivider />

        <SettingRow id="setting-data-export-markdown" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.export_menu.markdown')}</SettingRowTitle>
          <Switch
            checked={exportMenuOptions.markdown}
            onCheckedChange={(checked) => handleToggleOption('markdown', checked)}
          />
        </SettingRow>
        <SettingDivider />

        <SettingRow>
          <SettingRowTitle>{t('settings.data.export_menu.markdown_reason')}</SettingRowTitle>
          <Switch
            checked={exportMenuOptions.markdown_reason}
            onCheckedChange={(checked) => handleToggleOption('markdown_reason', checked)}
          />
        </SettingRow>
        <SettingDivider />

        <SettingRow id="setting-data-export-docx" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.export_menu.docx')}</SettingRowTitle>
          <Switch checked={exportMenuOptions.docx} onCheckedChange={(checked) => handleToggleOption('docx', checked)} />
        </SettingRow>
        <SettingDivider />

        <SettingSubtitle className="py-3">{t('settings.data.export_menu.categories.apps')}</SettingSubtitle>
        <SettingDivider />

        <SettingRow>
          <SettingRowTitle>{t('settings.data.export_menu.notion')}</SettingRowTitle>
          <Switch
            checked={exportMenuOptions.notion}
            onCheckedChange={(checked) => handleToggleOption('notion', checked)}
          />
        </SettingRow>
        <SettingDivider />

        <SettingRow>
          <SettingRowTitle>{t('settings.data.export_menu.yuque')}</SettingRowTitle>
          <Switch
            checked={exportMenuOptions.yuque}
            onCheckedChange={(checked) => handleToggleOption('yuque', checked)}
          />
        </SettingRow>
        <SettingDivider />

        <SettingRow>
          <SettingRowTitle>{t('settings.data.export_menu.obsidian')}</SettingRowTitle>
          <Switch
            checked={exportMenuOptions.obsidian}
            onCheckedChange={(checked) => handleToggleOption('obsidian', checked)}
          />
        </SettingRow>
        <SettingDivider />

        <SettingRow>
          <SettingRowTitle>{t('settings.data.export_menu.joplin')}</SettingRowTitle>
          <Switch
            checked={exportMenuOptions.joplin}
            onCheckedChange={(checked) => handleToggleOption('joplin', checked)}
          />
        </SettingRow>
        <SettingDivider />

        <SettingRow>
          <SettingRowTitle>{t('settings.data.export_menu.siyuan')}</SettingRowTitle>
          <Switch
            checked={exportMenuOptions.siyuan}
            onCheckedChange={(checked) => handleToggleOption('siyuan', checked)}
          />
        </SettingRow>
        <SettingDivider />

        <SettingSubtitle className="py-3">{t('settings.data.export_menu.categories.copy')}</SettingSubtitle>
        <SettingDivider />

        <SettingRow id="setting-data-export-plain-text" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.data.export_menu.plain_text')}</SettingRowTitle>
          <Switch
            checked={exportMenuOptions.plain_text}
            onCheckedChange={(checked) => handleToggleOption('plain_text', checked)}
          />
        </SettingRow>
      </SettingGroup>
    </>
  )
}

export default ExportMenuOptions
