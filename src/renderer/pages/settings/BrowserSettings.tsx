import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogTrigger,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  HelpTooltip
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { BrowserImportDialog } from '@renderer/components/BrowserImportDialog'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import {
  SettingDescription,
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { cacheService } from '@renderer/data/CacheService'
import { cn } from '@renderer/utils/style'
import type { BrowserStartPageMode } from '@shared/data/preference/preferenceTypes'

import { BrowserClearDialog } from './BrowserSettings/BrowserClearDialog'
import { BrowserHistoryDialog } from './BrowserSettings/BrowserHistoryDialog'
import {
  settingsFlatDividerClassName,
  settingsFlatFieldClassName,
  settingsFlatGroupClassName,
  settingsSelectContentClassName
} from './settingsStyles'

const sections = [
  {
    kind: 'import',
    title: 'settings.browser.import',
    help: 'settings.browser.importHelp',
    action: 'settings.browser.importAction'
  },
  {
    kind: 'history',
    title: 'settings.browser.history',
    help: 'settings.browser.historyHelp',
    action: 'settings.browser.manage'
  },
  { kind: 'clear', title: 'settings.browser.clear', help: 'settings.browser.clearHelp', action: 'common.clear' }
] as const

export function BrowserSettings() {
  const { t } = useTranslation()
  const [openLinks, setOpenLinks] = usePreference('app.browser.open_links_in_browser')
  const [openChatLinks, setOpenChatLinks] = usePreference('app.browser.open_chat_links_in_right_panel')
  const [savingChatLinks, setSavingChatLinks] = useState(false)
  const [chatLinksError, setChatLinksError] = useState(false)
  const [autoOpenPanel, setAutoOpenPanel] = usePreference('app.browser.auto_open_panel')
  const [enabled, setEnabled] = usePreference('app.browser.agent_control.enabled')
  const [startPageMode, setStartPageMode] = usePreference('app.browser.start_page.mode')
  const [customUrl, setCustomUrl] = usePreference('app.browser.start_page.custom_url', { optimistic: false })
  const [customUrlDraft, setCustomUrlDraft] = useState(typeof customUrl === 'string' ? customUrl : '')
  const customUrlSaving = useRef(false)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<{ error: unknown; operation: string } | null>(null)
  const [dialog, setDialog] = useState<'import' | 'history' | 'clear' | null>(null)
  const isCustomStartPage = startPageMode === 'custom'

  useEffect(() => {
    setCustomUrlDraft(typeof customUrl === 'string' ? customUrl : '')
  }, [customUrl])

  const saveCustomUrl = async () => {
    const value = customUrlDraft.trim()
    if (!isCustomStartPage || customUrlSaving.current || value === customUrl) return
    customUrlSaving.current = true
    setSaving(true)
    setFailure(null)
    try {
      await setCustomUrl(value)
    } catch (caught) {
      setFailure({ error: caught, operation: 'browser.start_page.custom_url' })
    } finally {
      customUrlSaving.current = false
      setSaving(false)
    }
  }

  return (
    <SettingsContentColumn>
      <SettingsPageHeader title={t('settings.browser.title')} help={t('settings.browser.description')} />
      <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-6')}>
        <SettingRow id="setting-browser-agent-control" className="scroll-mt-6 flex-nowrap">
          <div className="min-w-0">
            <SettingRowTitle className="flex items-center gap-1.5">
              <span id="browser-control-title">{t('settings.browser.control')}</span>{' '}
              <span id="browser-control-help" className="sr-only">
                {t('settings.browser.controlHelp')}
              </span>
              <HelpTooltip content={t('settings.browser.controlHelp')} />
            </SettingRowTitle>
          </div>
          <Switch
            id="browser-agent-control"
            aria-labelledby="browser-control-title"
            aria-describedby="browser-control-help"
            checked={enabled}
            disabled={saving}
            onCheckedChange={async (value) => {
              setSaving(true)
              setFailure(null)
              try {
                await setEnabled(value)
              } catch (caught) {
                setFailure({ error: caught, operation: 'browser.agent_control' })
              } finally {
                setSaving(false)
              }
            }}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-browser-auto-open-panel" className="scroll-mt-6 flex-nowrap">
          <div className="min-w-0">
            <SettingRowTitle className="flex items-center gap-1.5">
              <span id="browser-auto-open-panel-title">{t('settings.browser.autoOpenPanel')}</span>{' '}
              <span id="browser-auto-open-panel-help" className="sr-only">
                {t('settings.browser.autoOpenPanelHelp')}
              </span>
              <HelpTooltip content={t('settings.browser.autoOpenPanelHelp')} />
            </SettingRowTitle>
          </div>
          <Switch
            id="browser-auto-open-panel"
            aria-labelledby="browser-auto-open-panel-title"
            aria-describedby="browser-auto-open-panel-help"
            checked={autoOpenPanel}
            disabled={saving}
            onCheckedChange={async (value) => {
              setSaving(true)
              setFailure(null)
              try {
                await setAutoOpenPanel(value)
              } catch (caught) {
                setFailure({ error: caught, operation: 'browser.auto_open_panel' })
              } finally {
                setSaving(false)
              }
            }}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-browser-open-links" className="scroll-mt-6 flex-nowrap">
          <div className="min-w-0">
            <SettingRowTitle className="flex items-center gap-1.5">
              <span id="browser-open-links-title">{t('settings.browser.openLinks')}</span>{' '}
              <span id="browser-open-links-help" className="sr-only">
                {t('settings.browser.openLinksHelp')}
              </span>
              <HelpTooltip content={t('settings.browser.openLinksHelp')} />
            </SettingRowTitle>
          </div>
          <Switch
            id="browser-open-links"
            aria-labelledby="browser-open-links-title"
            aria-describedby="browser-open-links-help"
            checked={openLinks}
            disabled={saving}
            onCheckedChange={async (value) => {
              setSaving(true)
              setFailure(null)
              try {
                await setOpenLinks(value)
              } catch (caught) {
                setFailure({ error: caught, operation: 'browser.open_links' })
              } finally {
                setSaving(false)
              }
            }}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-browser-open-chat-links" className="scroll-mt-6 flex-nowrap">
          <div className="min-w-0">
            <SettingRowTitle className="flex items-center gap-1.5">
              <span id="browser-open-chat-links-title">{t('settings.browser.openChatLinks')}</span>{' '}
              <span id="browser-open-chat-links-help" className="sr-only">
                {t('settings.browser.openChatLinksHelp')}
              </span>
              <HelpTooltip content={t('settings.browser.openChatLinksHelp')} />
            </SettingRowTitle>
          </div>
          <Switch
            id="browser-open-chat-links"
            aria-labelledby="browser-open-chat-links-title"
            aria-describedby="browser-open-chat-links-help"
            checked={openChatLinks}
            disabled={savingChatLinks}
            onCheckedChange={async (value) => {
              setSavingChatLinks(true)
              setChatLinksError(false)
              try {
                await setOpenChatLinks(value)
              } catch {
                setChatLinksError(true)
              } finally {
                setSavingChatLinks(false)
              }
            }}
          />
        </SettingRow>
        {chatLinksError && (
          <p role="alert" className="mt-2 text-sm text-error">
            {t('settings.browser.error')}
          </p>
        )}
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-browser-start-page" className="scroll-mt-6">
          <SettingRowTitle>
            {t('settings.browser.startPage')} <HelpTooltip content={t('settings.browser.startPageHelp')} />
          </SettingRowTitle>
          <Select
            value={startPageMode === 'last' || startPageMode === 'custom' ? startPageMode : 'blank'}
            disabled={saving}
            onValueChange={async (value) => {
              setSaving(true)
              setFailure(null)
              try {
                await setStartPageMode(value as BrowserStartPageMode)
                if (startPageMode === 'last' && value !== 'last') {
                  cacheService.setPersist('ui.browser.last_urls', {})
                }
              } catch (caught) {
                setFailure({ error: caught, operation: 'browser.start_page.mode' })
              } finally {
                setSaving(false)
              }
            }}>
            <SelectTrigger
              size="sm"
              aria-label={t('settings.browser.startPage')}
              className={cn(settingsFlatFieldClassName, 'ml-auto')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end" className={settingsSelectContentClassName}>
              <SelectItem value="blank">{t('settings.browser.startPageBlank')}</SelectItem>
              <SelectItem value="last">{t('settings.browser.startPageLast')}</SelectItem>
              <SelectItem value="custom">{t('settings.browser.startPageCustom')}</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle className={cn(!isCustomStartPage && 'text-foreground-tertiary')}>
            <span id="browser-start-page-custom-title">{t('settings.browser.startPageCustomUrl')}</span>
            <HelpTooltip content={t('settings.browser.startPageCustomUrlHelp')} />
          </SettingRowTitle>
          <SettingDescription id="browser-start-page-custom-help" className="sr-only">
            {t('settings.browser.startPageCustomUrlHelp')}
          </SettingDescription>
          <Input
            aria-labelledby="browser-start-page-custom-title"
            aria-describedby="browser-start-page-custom-help"
            value={customUrlDraft}
            disabled={saving || !isCustomStartPage}
            className={cn(settingsFlatFieldClassName, 'ml-auto h-8 text-left')}
            onChange={(event) => setCustomUrlDraft(event.target.value)}
            onBlur={() => void saveCustomUrl()}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
              event.preventDefault()
              void saveCustomUrl()
            }}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        {failure && (
          <ErrorNotice
            variant="inline"
            className="mt-2"
            title={t('settings.browser.error')}
            detail={
              <ErrorDetailAction
                error={failure.error}
                message={t('settings.browser.error')}
                source="settings.browser"
                operation={failure.operation}
              />
            }
          />
        )}
      </SettingGroup>
      <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.browser.dataSection')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        {sections.map(({ kind, title, help, action }) => (
          <Dialog key={kind} open={dialog === kind} onOpenChange={(open) => setDialog(open ? kind : null)}>
            <SettingRow id={`setting-browser-${kind}`} className="scroll-mt-6">
              <div className="min-w-0 flex-1">
                <SettingRowTitle className="flex items-center gap-1.5">
                  <span id={`browser-${kind}-title`}>{t(title)}</span> <HelpTooltip content={t(help)} />
                </SettingRowTitle>
              </div>
              <DialogTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="ml-auto h-8"
                  aria-labelledby={`browser-${kind}-action browser-${kind}-title`}>
                  <span id={`browser-${kind}-action`}>{t(action)}</span>
                </Button>
              </DialogTrigger>
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />
            {kind === 'import' ? (
              <BrowserImportDialog onDone={() => setDialog(null)} />
            ) : kind === 'history' ? (
              <BrowserHistoryDialog onOpenPage={() => setDialog(null)} />
            ) : (
              <BrowserClearDialog onDone={() => setDialog(null)} />
            )}
          </Dialog>
        ))}
      </SettingGroup>
    </SettingsContentColumn>
  )
}
