import { getRouteApi, useNavigate } from '@tanstack/react-router'
import { BookOpen, CloudUpload, FileText, FolderCog, FolderInput, HardDrive, Import, Server } from 'lucide-react'
import type { ReactNode } from 'react'
import { type FC, lazy, Suspense, useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { MenuDivider, RowFlex } from '@cherrystudio/ui'
import { SettingsContentColumn } from '@renderer/components/SettingsPrimitives'
import { useTheme } from '@renderer/hooks/useTheme'
import {
  settingsSubmenuDividerClassName,
  settingsSubmenuSectionTitleClassName
} from '@renderer/pages/settings/settingsStyles'
import type { AppRouter } from '@renderer/types/router'
import { cn } from '@renderer/utils/style'

import { SettingsSubmenu, SettingsSubmenuItem } from '../SettingsSubmenu'
import BasicDataSettings from './BasicDataSettings'
import { JoplinIcon, NotionIcon, NutstoreIcon, ObsidianIcon, SiyuanIcon } from './DataIntegrationIcons'
import { DATA_PANEL_KEYS, type DataPanelKey, DEFAULT_DATA_PANEL, LOCAL_STORAGE_SUBVIEWS } from './dataPanels'

const dataRouteApi = getRouteApi('/settings/data')

const ExportMenuOptions = lazy(() => import('./ExportMenuSettings'))
const JoplinSettings = lazy(() => import('./JoplinSettings'))
const LocalBackupSettings = lazy(() => import('./LocalBackupSettings'))
const LocalStorageSettings = lazy(() => import('./LocalStorageSettings/LocalStorageSettings'))
const MarkdownExportSettings = lazy(() => import('./MarkdownExportSettings'))
const NotionSettings = lazy(() => import('./NotionSettings'))
const NutstoreSettings = lazy(() => import('./NutstoreSettings'))
const ObsidianSettings = lazy(() => import('./ObsidianSettings'))
const S3Settings = lazy(() => import('./S3Settings'))
const SiyuanSettings = lazy(() => import('./SiyuanSettings'))
const WebDavSettings = lazy(() => import('./WebDavSettings'))
const YuqueSettings = lazy(() => import('./YuqueSettings'))
const ImportMenuOptions = lazy(() => import('./ImportMenuSettings'))

type DataMenuItem =
  | { key: DataPanelKey; title: string; icon: ReactNode; isDivider?: undefined }
  | { key: string; isDivider: true; text: string; title?: undefined; icon?: undefined }

const DataSettings: FC = () => {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const navigate = useNavigate()
  // The URL is the single source of truth for the active panel (search jumps
  // arrive as /settings/data?panel=<key>; menu clicks write it back with
  // replace). Unknown values were already dropped by the route schema.
  const search = dataRouteApi.useSearch<AppRouter>()
  const rawPanel = typeof search.panel === 'string' ? search.panel : undefined
  const panelParam = rawPanel && (DATA_PANEL_KEYS as readonly string[]).includes(rawPanel) ? rawPanel : undefined
  const menu = panelParam ?? DEFAULT_DATA_PANEL
  const rawView = typeof search.view === 'string' ? search.view : undefined
  const localStorageView = LOCAL_STORAGE_SUBVIEWS.find((view) => view === rawView)

  const viewport = useRef<HTMLDivElement>(null)
  const overviewScroll = useRef(0)
  const storageModels = menu === 'local_storage' && localStorageView === 'local_models'

  useLayoutEffect(() => {
    if (menu !== 'local_storage') {
      overviewScroll.current = 0
      return
    }
    if (viewport.current) viewport.current.scrollTop = localStorageView ? 0 : overviewScroll.current
  }, [menu, localStorageView])

  const menuItems: DataMenuItem[] = [
    { key: 'divider_data_management', isDivider: true, text: t('settings.data.divider.data_management') },
    { key: 'data', title: t('settings.data.data.title'), icon: <FolderCog size={16} /> },
    { key: 'local_storage', title: t('settings.data.local_storage.title'), icon: <HardDrive size={16} /> },
    { key: 'divider_1', isDivider: true, text: t('settings.data.divider.cloud_storage') },
    { key: 'local_backup', title: t('settings.data.local.title'), icon: <FolderCog size={16} /> },
    { key: 'webdav', title: t('settings.data.webdav.title'), icon: <CloudUpload size={16} /> },
    { key: 'nutstore', title: t('settings.data.nutstore.title'), icon: <NutstoreIcon size={16} /> },
    { key: 's3', title: t('settings.data.s3.title.label'), icon: <Server size={16} /> },
    { key: 'divider_2', isDivider: true, text: t('settings.data.divider.import_settings') },
    {
      key: 'import_settings',
      title: t('settings.data.import_settings.title'),
      icon: <Import size={16} />
    },
    { key: 'divider_3', isDivider: true, text: t('settings.data.divider.export_settings') },
    {
      key: 'export_menu',
      title: t('settings.data.export_menu.title'),
      icon: <FolderInput size={16} />
    },
    {
      key: 'markdown_export',
      title: t('settings.data.markdown_export.title'),
      icon: <FileText size={16} />
    },
    { key: 'divider_note_export', isDivider: true, text: t('settings.data.divider.note_export') },
    { key: 'notion', title: t('settings.data.notion.title'), icon: <NotionIcon size={16} /> },
    { key: 'yuque', title: t('settings.data.yuque.title'), icon: <BookOpen size={16} /> },
    { key: 'joplin', title: t('settings.data.joplin.title'), icon: <JoplinIcon size={16} /> },
    { key: 'obsidian', title: t('settings.data.obsidian.title'), icon: <ObsidianIcon size={16} /> },
    { key: 'siyuan', title: t('settings.data.siyuan.title'), icon: <SiyuanIcon size={16} /> }
  ]

  return (
    <RowFlex className="flex-1">
      <SettingsSubmenu label={t('settings.data.title')}>
        {menuItems.map((item, index) =>
          item.isDivider ? (
            <div key={item.key}>
              {index > 0 && <MenuDivider className={settingsSubmenuDividerClassName} />}
              <div className={cn(settingsSubmenuSectionTitleClassName, index === 0 && 'first:pt-2')}>{item.text}</div>
            </div>
          ) : (
            <SettingsSubmenuItem
              key={item.key}
              label={item.title}
              active={menu === item.key}
              onClick={() => void navigate({ to: '/settings/data', search: { panel: item.key }, replace: true })}
              icon={item.icon}
            />
          )
        )}
      </SettingsSubmenu>
      <SettingsContentColumn
        theme={theme}
        viewportProps={{ ref: viewport }}
        width={storageModels ? 'wide' : 'form'}
        contentProps={storageModels ? { className: 'h-full' } : undefined}
        innerClassName={storageModels ? 'flex h-full min-h-0 flex-col' : undefined}>
        {menu === 'data' ? (
          <BasicDataSettings />
        ) : (
          <Suspense fallback={null}>
            {menu === 'webdav' && <WebDavSettings />}
            {menu === 'nutstore' && <NutstoreSettings />}
            {menu === 's3' && <S3Settings />}
            {menu === 'import_settings' && <ImportMenuOptions />}
            {menu === 'export_menu' && <ExportMenuOptions />}
            {menu === 'markdown_export' && <MarkdownExportSettings />}
            {menu === 'local_backup' && <LocalBackupSettings />}
            {menu === 'local_storage' && (
              <LocalStorageSettings
                view={localStorageView}
                onViewChange={(nextView) => {
                  if (nextView && !localStorageView) overviewScroll.current = viewport.current?.scrollTop ?? 0
                  void navigate({
                    to: '/settings/data',
                    search: nextView ? { panel: 'local_storage', view: nextView } : { panel: 'local_storage' },
                    replace: !nextView
                  })
                }}
              />
            )}
            {menu === 'notion' && <NotionSettings />}
            {menu === 'yuque' && <YuqueSettings />}
            {menu === 'joplin' && <JoplinSettings />}
            {menu === 'obsidian' && <ObsidianSettings />}
            {menu === 'siyuan' && <SiyuanSettings />}
          </Suspense>
        )}
      </SettingsContentColumn>
    </RowFlex>
  )
}

export default DataSettings
