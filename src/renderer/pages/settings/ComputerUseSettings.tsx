import { RefreshCw } from 'lucide-react'
import { Fragment, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'
import useSWRMutation from 'swr/mutation'

import { Button, HelpTooltip, Switch, Tooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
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
import { ipcApi } from '@renderer/ipc'
import { isLinux } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'

import { settingsFlatDividerClassName, settingsFlatGroupClassName } from './settingsStyles'

const logger = loggerService.withContext('ComputerUseSettings')
const PERMISSION_KEY = 'computer_use.get_permission_status'

const permissionStatusKeys = {
  denied: 'settings.computerUse.status.denied',
  granted: 'settings.computerUse.status.granted',
  unavailable: 'settings.computerUse.status.unavailable',
  unknown: 'settings.computerUse.status.unknown'
}

export function ComputerUseSettings() {
  const { t } = useTranslation()
  const [approvedApps] = usePreference('app.computer_use.approved_apps')
  const [enabled, setEnabled] = usePreference('app.computer_use.agent_control.enabled')
  const [globalInput, setGlobalInput] = usePreference('app.computer_use.agent_control.global_input')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<unknown>(null)
  const { data, error, isLoading, isValidating, mutate } = useSWR(
    PERMISSION_KEY,
    () => ipcApi.request(PERMISSION_KEY),
    {
      revalidateOnFocus: true,
      focusThrottleInterval: 0,
      dedupingInterval: 0,
      revalidateOnReconnect: false,
      shouldRetryOnError: false,
      onError: (cause) => logger.warn('Permission query failed', cause)
    }
  )
  const {
    trigger,
    isMutating,
    error: requestError,
    reset
  } = useSWRMutation(
    PERMISSION_KEY,
    (_, { arg }: { arg: 'accessibility' | 'screenRecording' }) =>
      ipcApi.request('computer_use.request_permissions', { ids: [arg] }),
    {
      populateCache: true,
      throwOnError: false,
      onError: (cause) => logger.warn('Permission request failed', cause)
    }
  )
  const busy = isLoading || isValidating || isMutating
  const recheck = () => {
    reset()
    void mutate()
  }

  return (
    <SettingsContentColumn>
      <SettingsPageHeader title={t('settings.computerUse.title')} description={t('settings.computerUse.description')} />
      <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-6')}>
        <SettingRow className="flex-nowrap">
          <div className="min-w-0 flex-1">
            <SettingRowTitle className="flex items-center gap-1.5">
              <span id="computer-use-control-title">{t('settings.computerUse.control')}</span>{' '}
              <span id="computer-use-control-help" className="sr-only">
                {t('settings.computerUse.controlHelp')}
              </span>
              <HelpTooltip content={t('settings.computerUse.controlHelp')} />
            </SettingRowTitle>
          </div>
          <Switch
            checked={enabled}
            disabled={saving}
            aria-labelledby="computer-use-control-title"
            aria-describedby="computer-use-control-help"
            onCheckedChange={async (value) => {
              setSaving(true)
              setSaveError(null)
              try {
                await setEnabled(value)
              } catch (cause) {
                setSaveError(cause)
                logger.warn('Failed to change desktop control permission', cause as Error)
              } finally {
                setSaving(false)
              }
            }}
          />
        </SettingRow>
        {isLinux && (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow className="flex-nowrap">
              <div className="min-w-0 flex-1">
                <SettingRowTitle className={cn(!enabled && 'text-foreground-tertiary')}>
                  <span id="computer-use-global-input-title">{t('settings.computerUse.globalInput')}</span>
                  <HelpTooltip content={t('settings.computerUse.globalInputHelp')} />
                </SettingRowTitle>
                <SettingDescription id="computer-use-global-input-help" className="sr-only">
                  {t('settings.computerUse.globalInputHelp')}
                </SettingDescription>
              </div>
              <Switch
                checked={globalInput}
                disabled={saving || !enabled}
                aria-labelledby="computer-use-global-input-title"
                aria-describedby="computer-use-global-input-help"
                onCheckedChange={async (value) => {
                  setSaving(true)
                  setSaveError(null)
                  try {
                    await setGlobalInput(value)
                  } catch (cause) {
                    setSaveError(cause)
                    logger.warn('Failed to change the global input setting', cause as Error)
                  } finally {
                    setSaving(false)
                  }
                }}
              />
            </SettingRow>
          </>
        )}
        <SettingDivider className={settingsFlatDividerClassName} />
        {saveError != null && (
          <ErrorNotice
            variant="inline"
            className="mt-2"
            title={t('settings.computerUse.controlError')}
            detail={
              <ErrorDetailAction
                error={saveError}
                message={t('settings.computerUse.controlError')}
                operation="computer_use.preference"
                source="settings.computerUse"
              />
            }
          />
        )}
      </SettingGroup>
      <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle className="justify-start gap-1">
          <span role="heading" aria-level={2}>
            {t('settings.computerUse.permissions')}
          </span>
          <Tooltip content={t('settings.computerUse.recheck')}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
              aria-label={t('settings.computerUse.recheck')}
              disabled={busy}
              onClick={recheck}>
              <RefreshCw aria-hidden className="size-3.5" />
            </Button>
          </Tooltip>
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        {busy && (
          <SettingDescription role="status" className="mt-0 flex min-h-8 items-center">
            {t('common.loading')}
          </SettingDescription>
        )}
        {!error && data && (
          <>
            {data.permissions.length === 0 && (
              <SettingDescription className="mt-0 flex min-h-8 items-center">
                {t('settings.computerUse.noPermissions')}
              </SettingDescription>
            )}
            {data.permissions.map((permission, index) => {
              const id = permission.id
              const known = id === 'accessibility' || id === 'screenRecording'
              const label =
                id === 'accessibility'
                  ? t('settings.computerUse.accessibility')
                  : id === 'screenRecording'
                    ? t('settings.computerUse.screenRecording')
                    : permission.label
              return (
                <Fragment key={id}>
                  {index > 0 && <SettingDivider className={settingsFlatDividerClassName} />}
                  <SettingRow data-testid={`computer-use-permission-${id}`}>
                    <div className="min-w-0 flex-1">
                      <SettingRowTitle>{label}</SettingRowTitle>
                      <SettingDescription className="mt-1">
                        {t(permissionStatusKeys[permission.status === 'notDetermined' ? 'unknown' : permission.status])}
                      </SettingDescription>
                    </div>
                    {known &&
                      permission.status !== 'granted' &&
                      permission.status !== 'unavailable' &&
                      permission.interaction !== 'none' && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="ml-auto h-8"
                          disabled={busy}
                          aria-label={t('settings.computerUse.requestLabel', { permission: label })}
                          onClick={() => void trigger(id)}>
                          {t('settings.computerUse.request')}
                        </Button>
                      )}
                  </SettingRow>
                </Fragment>
              )
            })}
          </>
        )}
        {(error || requestError) && (
          <ErrorNotice
            variant="inline"
            className="mt-3"
            title={t('settings.computerUse.error')}
            detail={
              <ErrorDetailAction
                error={requestError ?? error}
                message={t('settings.computerUse.error')}
                operation={requestError ? 'computer_use.request_permissions' : 'computer_use.get_permission_status'}
                source="settings.computerUse"
              />
            }
          />
        )}
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.computerUse.approval.saved')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        {approvedApps.length === 0 && (
          <>
            <SettingDescription className="mt-0 flex min-h-8 items-center">
              {t('settings.computerUse.approval.empty')}
            </SettingDescription>
            <SettingDivider className={settingsFlatDividerClassName} />
          </>
        )}
        {approvedApps.map((identity) => (
          <Fragment key={identity}>
            <SettingRow>
              <span className="min-w-0 flex-1 text-sm break-all">{identity}</span>
              <Button
                variant="outline"
                size="sm"
                className="ml-auto h-8"
                disabled={saving}
                onClick={async () => {
                  setSaving(true)
                  setSaveError(null)
                  try {
                    await ipcApi.request('computer_use.revoke_approval', { identity })
                  } catch (error) {
                    logger.warn('Failed to revoke application approval', error as Error)
                    setSaveError(error)
                  } finally {
                    setSaving(false)
                  }
                }}>
                {t('common.delete')}
              </Button>
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />
          </Fragment>
        ))}
      </SettingGroup>
    </SettingsContentColumn>
  )
}
