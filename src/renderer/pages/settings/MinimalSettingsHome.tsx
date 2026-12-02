import { useNavigate } from '@tanstack/react-router'
import { ChevronRight } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { DefaultModelSelector } from '@renderer/components/DefaultModelSelector'
import {
  SettingDescription,
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useCherryCloudReceipt } from '@renderer/hooks/useCherryCloudReceipt'
import { useDefaultModel, useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { useTheme } from '@renderer/hooks/useTheme'
import { getThemeModeLabelKey } from '@renderer/i18n/label'
import { appLanguageOptions, isAppLanguage } from '@renderer/i18n/languages'
import { toast } from '@renderer/services/toast'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import type { Model } from '@shared/data/types/model'
import { isNonChatModel } from '@shared/utils/model'

import { InterfaceModeControl } from './LabsSettings'
import { MinimalModelConnection } from './ProviderSettings'

function SettingsLink({ label, value, onClick }: { label: string; value?: string; onClick: () => void }) {
  return (
    <SettingGroup className="p-0">
      <Button
        variant="ghost"
        className="h-auto min-h-14 w-full justify-between gap-3 rounded-xl px-4 py-4 font-normal"
        onClick={onClick}>
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
        {value && <span className="text-xs text-muted-foreground">{value}</span>}
        <ChevronRight aria-hidden className="text-muted-foreground" />
      </Button>
    </SettingGroup>
  )
}

export function MinimalSettingsHome({ onOpenAll }: { onOpenAll: () => void }) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { receipt } = useCherryCloudReceipt()
  const { settedTheme, setTheme } = useTheme()
  const [language, setLanguage] = usePreference('app.language')
  const [completionNotifications, setCompletionNotifications] = usePreference('app.notification.assistant.enabled')
  const { defaultModel, isDefaultModelLoading, setDefaultModel } = useDefaultModel()
  const { providers, hasLoaded: providersLoaded, error: providersError } = useProviders()
  const { models, isLoading: modelsLoading, error: modelsError } = useModels({ enabled: true })
  const modeLabelId = useId()
  const modelLabelId = useId()
  const themeLabelId = useId()
  const languageLabelId = useId()
  const notificationLabelId = useId()
  const [connecting, setConnecting] = useState(false)
  const currentLanguage = language ?? i18n?.resolvedLanguage
  const modelCatalogReady = providersLoaded && !providersError && !modelsLoading && !modelsError
  const enabledProviderIds = new Set(providers.filter((provider) => provider.isEnabled).map((provider) => provider.id))
  const isAvailableChatModel = (model: Model) => enabledProviderIds.has(model.providerId) && !isNonChatModel(model)
  const availableModels = models.filter(isAvailableChatModel)
  const selectedChatModel = availableModels.find((model) => model.id === defaultModel?.id)
  const canSelectModel = availableModels.length > 0
  const open = (to: string) => void navigate({ to })
  const connect = () => {
    if (providers.length > 0) setConnecting(true)
    else open('/settings/provider')
  }
  const reportFailure = () => toast.error(t('common.error'))

  return (
    <SettingsContentColumn>
      <SettingsLink
        label={t('settings.profile.title')}
        value={receipt?.status.phase === 'signed-in' ? t('settings.provider.cherry_cloud.logged_in') : undefined}
        onClick={() => open('/settings/profile')}
      />
      <SettingGroup>
        <SettingTitle>{t('settings.model')}</SettingTitle>
        <SettingDivider />
        <SettingRow>
          <div>
            <SettingRowTitle id={modelLabelId}>{t('settings.minimal.chat_model')}</SettingRowTitle>
            {modelCatalogReady && !canSelectModel && (
              <SettingDescription>{t('settings.minimal.connect_model_hint')}</SettingDescription>
            )}
          </div>
          {canSelectModel ? (
            <div role="group" aria-labelledby={modelLabelId} className="flex w-full max-w-72 min-w-0">
              <DefaultModelSelector
                model={selectedChatModel}
                providers={providers}
                filter={isAvailableChatModel}
                placeholder={t(isDefaultModelLoading ? 'common.loading' : 'settings.models.empty')}
                onSelect={(model) => {
                  if (model) void setDefaultModel(model).catch(reportFailure)
                }}
              />
            </div>
          ) : modelCatalogReady ? (
            <div className="flex flex-wrap gap-2">
              {receipt?.status.phase === 'signed-out' && (
                <Button variant="outline" onClick={() => open('/settings/profile')}>
                  {t('onboarding.welcome.login_cherry_cloud')}
                </Button>
              )}
              <Button onClick={connect}>{t('settings.minimal.connect_model')}</Button>
            </div>
          ) : (
            <span className="text-sm text-muted-foreground" role="status">
              {t(modelsError || providersError ? 'common.error' : 'common.loading')}
            </span>
          )}
        </SettingRow>
        {(canSelectModel || !modelCatalogReady) && (
          <>
            <SettingDivider />
            <SettingRow>
              <SettingRowTitle>{t('settings.provider.title')}</SettingRowTitle>
              <div className="flex flex-wrap gap-2">
                {canSelectModel && (
                  <Button size="sm" variant="outline" onClick={connect}>
                    {t('settings.minimal.connect_model')}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t('settings.provider.title')}
                  onClick={() => open('/settings/provider')}>
                  {t('common.open')}
                </Button>
              </div>
            </SettingRow>
          </>
        )}
      </SettingGroup>
      <SettingGroup>
        <SettingTitle>{t('settings.menuGroups.personal')}</SettingTitle>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle id={themeLabelId}>{t('settings.theme.title')}</SettingRowTitle>
          <Select value={settedTheme} onValueChange={(value) => setTheme(value as ThemeMode)}>
            <SelectTrigger size="sm" className="w-40" aria-labelledby={themeLabelId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {[ThemeMode.system, ThemeMode.light, ThemeMode.dark].map((theme) => (
                <SelectItem key={theme} value={theme}>
                  {t(getThemeModeLabelKey(theme))}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle id={languageLabelId}>{t('settings.general.interface_language')}</SettingRowTitle>
          <Select
            value={currentLanguage}
            onValueChange={(value) => {
              if (isAppLanguage(value)) void setLanguage(value).catch(reportFailure)
            }}>
            <SelectTrigger size="sm" className="w-40" aria-labelledby={languageLabelId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {appLanguageOptions.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle id={notificationLabelId}>{t('settings.notification.assistant')}</SettingRowTitle>
          <Switch
            aria-labelledby={notificationLabelId}
            checked={completionNotifications}
            onCheckedChange={(checked) => void setCompletionNotifications(checked).catch(reportFailure)}
          />
        </SettingRow>
      </SettingGroup>
      <SettingGroup>
        <SettingTitle>{t('settings.general.backup.title')}</SettingTitle>
        <SettingDivider />
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={() =>
              void import('./DataSettings/BackupPopup').then(({ default: popup }) => popup.show()).catch(reportFailure)
            }>
            {t('settings.general.backup.button')}
          </Button>
          <Button
            variant="outline"
            onClick={() =>
              void import('./DataSettings/RestorePopup').then(({ default: popup }) => popup.show()).catch(reportFailure)
            }>
            {t('settings.general.restore.button')}
          </Button>
        </div>
      </SettingGroup>
      <SettingGroup>
        <SettingRow>
          <SettingRowTitle id={modeLabelId}>{t('settings.labs.mode')}</SettingRowTitle>
          <InterfaceModeControl labelledBy={modeLabelId} />
        </SettingRow>
      </SettingGroup>
      <SettingsLink label={t('settings.minimal.all_settings')} onClick={onOpenAll} />
      {connecting && (
        <MinimalModelConnection
          providers={providers}
          onClose={() => setConnecting(false)}
          onOpenProviders={(providerId) => {
            setConnecting(false)
            void navigate({ to: '/settings/provider', search: { id: providerId } })
          }}
        />
      )}
    </SettingsContentColumn>
  )
}
