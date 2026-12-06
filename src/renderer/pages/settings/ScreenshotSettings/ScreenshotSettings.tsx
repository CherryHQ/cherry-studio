import { Link } from '@tanstack/react-router'
import { TriangleAlert } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, NormalTooltip, HelpTooltip, Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useLocalModel } from '@renderer/hooks/useLocalModel'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import { isMac, isWin } from '@renderer/utils/platform'
import { DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY } from '@shared/data/presets/localModel'
import type { OutputFor } from '@shared/ipc/types'
import { commandShortcutPreferenceKey } from '@shared/utils/command'
import { formatShortcutDisplay } from '@shared/utils/shortcut'

const logger = loggerService.withContext('ScreenshotSettings')

const CAPTURE_SHORTCUT_KEY = commandShortcutPreferenceKey('screenshot.capture')

type ScreenCaptureStatus = OutputFor<'system.mac.screen_capture_status'>

type PermissionView = 'request' | 'denied' | 'prompt-unavailable' | 'restart-required'

const PERMISSION_HINT_KEYS = {
  request: 'settings.screenshot.permission.request_hint',
  denied: 'settings.screenshot.permission.denied_hint',
  'prompt-unavailable': 'settings.screenshot.permission.prompt_unavailable_hint',
  'restart-required': 'settings.screenshot.permission.restart_hint'
} as const

/**
 * Which permission state the section shows, or `null` to hide it entirely.
 *
 * `promptUnavailable` is separate from the status because a request that leaves the status
 * undecided means the OS dialog never appeared (typical for an unsigned dev binary) — the
 * user can still reach the grant through System Settings, but asking again is pointless.
 */
function resolvePermissionView(
  status: ScreenCaptureStatus | null,
  restartRequired: boolean,
  promptUnavailable: boolean
): PermissionView | null {
  if (!isMac || status === null) return null
  if (restartRequired) return 'restart-required'
  if (status === 'authorized') return null
  if (status === 'denied' || status === 'restricted') return 'denied'
  if (promptUnavailable) return 'prompt-unavailable'
  return 'request'
}

const ScreenshotSettings: FC = () => {
  const { theme } = useTheme()
  const { t } = useTranslation()

  const [screenshotEnabled, setScreenshotEnabled] = usePreference('feature.screenshot.enabled')
  const [autoOcr, setAutoOcr] = usePreference('feature.screenshot.auto_ocr')
  const [captureBinding] = usePreference('shortcut.screenshot.capture')
  const ocrModel = useLocalModel(DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY.ocr)

  const captureShortcut = formatShortcutDisplay(captureBinding.binding, isMac)
  const captureShortcutEnabled = captureBinding.enabled

  /**
   * Whether the OS refused to register the capture accelerator.
   *
   * Main only emits on the transition, so a page opened after the fact shows nothing —
   * the same limitation the shortcut list has. The case that matters is covered: turning
   * the feature on triggers the registration attempt while the user is looking at this row.
   */
  const [shortcutConflict, setShortcutConflict] = useState(false)
  useEffect(() => {
    return window.api.shortcut.onRegistrationConflict(({ key, hasConflict }) => {
      if (key === CAPTURE_SHORTCUT_KEY) setShortcutConflict(hasConflict)
    })
  }, [])

  const [permissionStatus, setPermissionStatus] = useState<ScreenCaptureStatus | null>(null)
  const [restartRequired, setRestartRequired] = useState(false)
  const [promptUnavailable, setPromptUnavailable] = useState(false)

  useEffect(() => {
    if (!isMac) return
    let mounted = true
    ipcApi
      .request('system.mac.screen_capture_status')
      .then((status) => {
        if (mounted) setPermissionStatus(status)
      })
      .catch((error) => logger.warn('Failed to read the screen recording permission status', error as Error))
    return () => {
      mounted = false
    }
  }, [])

  const requestPermission = () => {
    ipcApi
      .request('system.mac.request_screen_capture')
      .then((status) => {
        setPermissionStatus(status)
        // macOS applies a newly granted screen-recording permission only to a fresh process.
        setRestartRequired(status === 'authorized')
        setPromptUnavailable(status === 'not-determined')
      })
      .catch((error) => logger.warn('Screen recording permission request failed', error as Error))
  }

  const openSystemSettings = () => {
    ipcApi
      .request('system.mac.open_screen_capture_settings')
      .catch((error) => logger.warn('Failed to open the screen recording settings pane', error as Error))
  }

  const relaunch = () => {
    ipcApi.request('app.relaunch').catch((error) => logger.warn('Failed to relaunch the app', error as Error))
  }

  const permissionView = resolvePermissionView(permissionStatus, restartRequired, promptUnavailable)
  const systemOcrAvailable = isMac || isWin
  const ocrReady = systemOcrAvailable || ocrModel.status === 'ready'

  return (
    <SettingsContentColumn theme={theme}>
      <SettingsPageHeader title={t('settings.screenshot.title')} description={t('settings.screenshot.description')} />
      <SettingGroup theme={theme}>
        <SettingRow>
          <SettingRowTitle>
            {t('settings.screenshot.enable.title')}
            <HelpTooltip content={t('settings.screenshot.enable.description')} />
          </SettingRowTitle>
          <Switch
            aria-label={t('settings.screenshot.enable.title')}
            checked={screenshotEnabled}
            onCheckedChange={(checked) => void setScreenshotEnabled(checked)}
          />
        </SettingRow>
        {permissionView && (
          <div className="mt-2 flex items-center justify-between gap-3 rounded-xl border border-border p-3">
            <div className="min-w-0">
              <p className="text-sm text-foreground">{t('settings.screenshot.permission.title')}</p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">{t(PERMISSION_HINT_KEYS[permissionView])}</p>
            </div>
            {permissionView === 'restart-required' ? (
              <Button size="sm" className="shrink-0" onClick={relaunch}>
                {t('settings.screenshot.permission.restart')}
              </Button>
            ) : permissionView === 'request' ? (
              <Button size="sm" variant="outline" className="shrink-0" onClick={requestPermission}>
                {t('settings.screenshot.permission.grant')}
              </Button>
            ) : (
              <Button size="sm" variant="outline" className="shrink-0" onClick={openSystemSettings}>
                {t('settings.screenshot.permission.open_settings')}
              </Button>
            )}
          </div>
        )}

        <SettingDivider />
        <SettingRow className="gap-3">
          <SettingRowTitle>
            {t('settings.screenshot.shortcut.title')}
            <HelpTooltip content={t('settings.screenshot.shortcut.description')} />
          </SettingRowTitle>
          <div className="flex shrink-0 items-center gap-2">
            {captureShortcut ? (
              <>
                {/* The badge alone would read as "bound, therefore working" — the whole
                    point of this state is that the binding exists and does nothing. */}
                {shortcutConflict && (
                  <NormalTooltip content={t('settings.shortcuts.occupied_by_other_application')}>
                    {/* aria-label because lucide icons are aria-hidden and a tooltip is not
                        an accessible name — the warning would exist only for sighted users. */}
                    <TriangleAlert
                      aria-label={t('settings.shortcuts.occupied_by_other_application')}
                      className="size-4 shrink-0 text-destructive"
                    />
                  </NormalTooltip>
                )}
                <Badge variant={captureShortcutEnabled ? 'default' : 'outline'}>{captureShortcut}</Badge>
                {/* Spelled out, not left to the badge variant: nobody reads filled-vs-outline
                    as on-vs-off, and a bound-but-disabled shortcut looks like a working one. */}
                {!captureShortcutEnabled && (
                  <span className="text-xs text-muted-foreground">{t('settings.screenshot.shortcut.disabled')}</span>
                )}
              </>
            ) : (
              <span className="text-xs text-muted-foreground">{t('settings.screenshot.shortcut.unset')}</span>
            )}
            {/* Carries the command id so the shortcut page scrolls to this row instead of
                dropping the user at the top of a long list. */}
            <Link
              to="/settings/shortcut"
              search={{ command: 'screenshot.capture' }}
              className="text-xs text-link hover:underline focus-visible:underline focus-visible:outline-hidden">
              {t('settings.screenshot.shortcut.link')}
            </Link>
          </div>
        </SettingRow>
      </SettingGroup>
      <SettingGroup theme={theme}>
        <SettingTitle>{t('settings.screenshot.ocr.title')}</SettingTitle>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>
            {t('settings.screenshot.ocr.auto.title')}
            <HelpTooltip content={t('settings.screenshot.ocr.auto.description')} />
          </SettingRowTitle>
          <div className="flex shrink-0 items-center gap-2.5">
            {systemOcrAvailable ? (
              <Badge variant="secondary">{t('provider.system')}</Badge>
            ) : ocrReady ? (
              <Badge variant="secondary">{t('settings.screenshot.ocr.model.ready')}</Badge>
            ) : null}
            <Switch
              aria-label={t('settings.screenshot.ocr.auto.title')}
              checked={autoOcr}
              disabled={!ocrReady}
              onCheckedChange={(checked) => void setAutoOcr(checked)}
            />
          </div>
        </SettingRow>
        {!ocrReady && (
          <>
            <SettingDivider />
            {ocrModel.status === 'downloading' ? (
              <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                <span>{t('settings.screenshot.ocr.model.downloading')}</span>
                <span>{ocrModel.percent}%</span>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs leading-5 text-muted-foreground">
                  {t('settings.screenshot.ocr.model.unavailable')}
                </span>
                <Link
                  to="/settings/local-models"
                  className="shrink-0 text-xs text-link hover:underline focus-visible:underline focus-visible:outline-hidden">
                  {t('settings.screenshot.ocr.model.link')}
                </Link>
              </div>
            )}
          </>
        )}
      </SettingGroup>
    </SettingsContentColumn>
  )
}

export default ScreenshotSettings
