import { Bug, ChevronDown } from 'lucide-react'
import type { FC, FocusEvent } from 'react'
import { useCallback, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Flex,
  HelpTooltip,
  Input,
  InputNumber,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useMultiplePreferences, usePreference } from '@data/hooks/usePreference'
import { CherryCloudModelSelector as ModelSelector } from '@renderer/components/cherryCloud/CherryCloudModelSelector'
import { useCherryCloudModelSelectorData } from '@renderer/components/cherryCloud/useCherryCloudModelSelectorData'
import CopyButton from '@renderer/components/CopyButton'
import {
  countStaleSelectedModelIds,
  hasStaleSelectedModelIds,
  type ModelSelectorFilter
} from '@renderer/components/ModelSelector'
import { AgentLanguageField } from '@renderer/components/resourceCatalog/dialogs/components/AgentLanguageField'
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
import { useTheme } from '@renderer/hooks/useTheme'
import { useTimer } from '@renderer/hooks/useTimer'
import { appLanguageOptions, isAppLanguage } from '@renderer/i18n/languages'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatFieldClassName,
  settingsFlatGroupClassName,
  settingsSelectContentClassName
} from '@renderer/pages/settings/settingsStyles'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { formatErrorMessage } from '@renderer/utils/error'
import { isValidProxyUrl } from '@renderer/utils/url'
import {
  APPROVAL_IDLE_TIMEOUT_PRESET_MINUTES,
  normalizeApprovalIdleTimeoutMinutes,
  normalizeStreamIdleTimeoutMinutes,
  STREAM_IDLE_TIMEOUT_PRESET_MINUTES
} from '@shared/ai/streamTimeouts'
import { CHERRY_CLOUD_AUTO_MODEL_ID, isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import { isUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { OutputFor } from '@shared/ipc/types'
import { defaultLanguage } from '@shared/utils/languages'
import { isNonChatModel } from '@shared/utils/model'

import { ContextManagementSettings } from './ContextManagementSettings'
import { DefaultMcpServersSettings } from './DefaultMcpServersSettings'

function getRetryFallbackModelsTriggerLabel(
  rawFallbackModelIds: readonly UniqueModelId[],
  resolvedFallbackModelIds: readonly UniqueModelId[],
  t: (key: string, options?: Record<string, number>) => string
) {
  if (rawFallbackModelIds.length === 0) {
    return t('settings.models.empty')
  }

  const staleCount = countStaleSelectedModelIds(rawFallbackModelIds, resolvedFallbackModelIds)
  const validCount = resolvedFallbackModelIds.length

  if (validCount === 0) {
    return t('settings.models.retry.fallback_models_unavailable', { count: staleCount })
  }

  if (staleCount > 0) {
    return t('settings.models.retry.fallback_models_count_with_invalid', {
      valid: validCount,
      invalid: staleCount
    })
  }

  return t('settings.models.retry.fallback_models_count', { count: validCount })
}

const defaultByPassRules = 'localhost,127.0.0.1,::1'

const TRAY_PREFERENCE_KEYS = {
  enabled: 'app.tray.enabled',
  onClose: 'app.tray.on_close',
  onLaunch: 'app.tray.on_launch',
  clickTrayToShowQuickAssistant: 'feature.quick_assistant.click_tray_to_show'
} as const

const GeneralSettings: FC = () => {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const { setTimeoutTimer } = useTimer()

  const [language, setLanguage] = usePreference('app.language')
  const [disableHardwareAcceleration, setDisableHardwareAcceleration] = usePreference(
    'BootConfig.app.disable_hardware_acceleration'
  )
  const [launchOnBoot, setLaunchOnBoot] = usePreference('app.launch_on_boot')
  const [trayPreferences, setTrayPreferences] = useMultiplePreferences(TRAY_PREFERENCE_KEYS)
  const { enabled: tray, onClose: trayOnClose, onLaunch: launchToTray } = trayPreferences
  const [preventSleepWhenBusy, setPreventSleepWhenBusy] = usePreference('app.power.prevent_sleep_when_busy')
  const [approvalIdleTimeoutMinutes, setApprovalIdleTimeoutMinutes] = usePreference(
    'chat.stream.approval_idle_timeout_minutes'
  )
  const [streamIdleTimeoutMinutes, setStreamIdleTimeoutMinutes] = usePreference('chat.stream.idle_timeout_minutes')
  const [allowPrivateNetworkFetch, setAllowPrivateNetworkFetch] = usePreference('app.fetch.allow_private_network')
  const [promptSuggestions, setPromptSuggestions] = usePreference('agent.input.suggestions.enabled')
  const [commitAttribution, setCommitAttribution] = usePreference('agent.commit_attribution.enabled')
  const [storeProxyMode, setProxyMode] = usePreference('app.proxy.mode')
  const [storeProxyBypassRules, _setProxyBypassRules] = usePreference('app.proxy.bypass_rules')
  const [storeProxyUrl, _setProxyUrl] = usePreference('app.proxy.url')
  const [enableDeveloperMode, setEnableDeveloperMode] = usePreference('app.developer_mode.enabled')
  const [remoteDebuggingEnabled, setRemoteDebuggingEnabled] = usePreference('BootConfig.app.remote_debugging.enabled', {
    optimistic: false
  })
  const [remoteDebuggingPort, setRemoteDebuggingPort] = usePreference('BootConfig.app.remote_debugging.port', {
    optimistic: false
  })
  const [clientId] = usePreference('app.user.id')
  const [retryEnabled, setRetryEnabled] = usePreference('chat.retry.enabled')
  const [retryMaxAttempts, setRetryMaxAttempts] = usePreference('chat.retry.max_attempts')
  const [retryBackoffEnabled, setRetryBackoffEnabled] = usePreference('chat.retry.backoff_enabled')
  const [retryFallbackModelIds, setRetryFallbackModelIds] = usePreference('chat.retry.fallback_model_ids')
  const [agentLanguage, setAgentLanguage] = usePreference('agent.language')
  const [imageRetryMaxAttempts, setImageRetryMaxAttempts] = usePreference('image.retry.max_attempts')
  const resolvedLanguage = i18n.resolvedLanguage ?? i18n.language
  const displayLanguage = isAppLanguage(language)
    ? language
    : isAppLanguage(resolvedLanguage)
      ? resolvedLanguage
      : defaultLanguage
  const [proxyUrl, setProxyUrl] = useState<string>(storeProxyUrl)
  const [proxyBypassRules, setProxyBypassRules] = useState<string>(storeProxyBypassRules)
  const developerActionId = useId()
  const [isSavingDeveloperSettings, setIsSavingDeveloperSettings] = useState(false)
  const developerSettingsSaving = useRef(false)
  const [proxyTestLoading, setProxyTestLoading] = useState(false)
  const [proxyTestResult, setProxyTestResult] = useState<OutputFor<'proxy.test_connection'> | null>(null)
  const proxyTestGeneration = useRef(0)
  const proxyTestInput = useRef({ mode: storeProxyMode, url: storeProxyUrl, bypassRules: storeProxyBypassRules })
  const proxyTestButtonRef = useRef<HTMLButtonElement>(null)
  const pendingProxyPreferenceSave = useRef<(() => void) | null>(null)
  // A fallback runs as a plain model, and Auto runs only through its own planner.
  const fallbackModelFilter = useCallback<ModelSelectorFilter>(
    (model) => !isNonChatModel(model) && model.id !== CHERRY_CLOUD_AUTO_MODEL_ID,
    []
  )
  const configuredRetryFallbackModelIds = useMemo(() => retryFallbackModelIds ?? [], [retryFallbackModelIds])
  const {
    resolvedSelectedModelIds: resolvedRetryFallbackModelIds,
    isLoading: isFallbackSelectorDataLoading,
    modelsError: fallbackModelsCatalogError,
    providersError: fallbackProvidersCatalogError,
    cloudAvailabilityReady: fallbackCloudAvailabilityReady,
    cloudAvailabilityError: fallbackCloudAvailabilityError
  } = useCherryCloudModelSelectorData({
    filter: fallbackModelFilter,
    selectedModelIds: configuredRetryFallbackModelIds,
    searchText: '',
    showTagFilter: false,
    showPinnedModels: false
  })
  // Catalog failures make all selections unknown. Cloud sync only affects managed
  // Cloud IDs, so it must not hide known stale non-Cloud selections.
  const canEvaluateFallbackStale =
    !isFallbackSelectorDataLoading && fallbackModelsCatalogError == null && fallbackProvidersCatalogError == null
  const isFallbackCloudAvailabilityKnown = fallbackCloudAvailabilityReady && fallbackCloudAvailabilityError == null
  const classifiedRetryFallbackModelIds = useMemo(() => {
    if (isFallbackCloudAvailabilityKnown) return resolvedRetryFallbackModelIds
    const unknownCloudIds = configuredRetryFallbackModelIds.filter(
      (id) => isUniqueModelId(id) && isManagedCherryCloudModel(parseUniqueModelId(id).providerId)
    )
    // Presentation-only: keep unknown Cloud selections neutral. Do not change
    // selector resolution, persisted IDs, or runtime fallback behavior.
    return [...new Set([...resolvedRetryFallbackModelIds, ...unknownCloudIds])]
  }, [configuredRetryFallbackModelIds, isFallbackCloudAvailabilityKnown, resolvedRetryFallbackModelIds])
  const hasInvalidRetryFallbackModels =
    canEvaluateFallbackStale &&
    hasStaleSelectedModelIds(configuredRetryFallbackModelIds, classifiedRetryFallbackModelIds)
  const retryFallbackModelsTriggerLabel = canEvaluateFallbackStale
    ? getRetryFallbackModelsTriggerLabel(configuredRetryFallbackModelIds, classifiedRetryFallbackModelIds, t)
    : configuredRetryFallbackModelIds.length > 0
      ? t('settings.models.retry.fallback_models_count', { count: configuredRetryFallbackModelIds.length })
      : t('settings.models.empty')

  const proxyModeOptions: { value: 'system' | 'custom' | 'none'; label: string }[] = [
    { value: 'system', label: t('settings.proxy.mode.system') },
    { value: 'custom', label: t('settings.proxy.mode.custom') },
    { value: 'none', label: t('settings.proxy.mode.none') }
  ]

  const formatTimeoutMinutesLabel = (minutes: number): string => {
    switch (minutes) {
      case 0:
        return t('settings.runtime.timeout.no_timeout')
      case 30:
        return t('settings.runtime.timeout.minutes_30')
      case 60:
        return t('settings.runtime.timeout.hours_1')
      case 120:
        return t('settings.runtime.timeout.hours_2_default')
      case 240:
        return t('settings.runtime.timeout.hours_4')
      case 480:
        return t('settings.runtime.timeout.hours_8')
      case 1440:
        return t('settings.runtime.timeout.hours_24')
      default:
        return t('settings.runtime.timeout.custom_minutes', { minutes })
    }
  }

  const normalizedApprovalTimeout = normalizeApprovalIdleTimeoutMinutes(approvalIdleTimeoutMinutes)
  const approvalTimeoutOptions = (
    APPROVAL_IDLE_TIMEOUT_PRESET_MINUTES.includes(
      normalizedApprovalTimeout as (typeof APPROVAL_IDLE_TIMEOUT_PRESET_MINUTES)[number]
    )
      ? [...APPROVAL_IDLE_TIMEOUT_PRESET_MINUTES]
      : [normalizedApprovalTimeout, ...APPROVAL_IDLE_TIMEOUT_PRESET_MINUTES]
  ).map((minutes) => ({
    value: String(minutes),
    label: formatTimeoutMinutesLabel(minutes)
  }))

  const normalizedStreamIdleTimeout = normalizeStreamIdleTimeoutMinutes(streamIdleTimeoutMinutes)
  const streamIdleTimeoutOptions = (
    STREAM_IDLE_TIMEOUT_PRESET_MINUTES.includes(
      normalizedStreamIdleTimeout as (typeof STREAM_IDLE_TIMEOUT_PRESET_MINUTES)[number]
    )
      ? [...STREAM_IDLE_TIMEOUT_PRESET_MINUTES]
      : [normalizedStreamIdleTimeout, ...STREAM_IDLE_TIMEOUT_PRESET_MINUTES]
  ).map((minutes) => ({
    value: String(minutes),
    label: formatTimeoutMinutesLabel(minutes)
  }))

  const updateTray = (isShowTray: boolean) => {
    void setTrayPreferences(
      isShowTray
        ? { enabled: true }
        : { enabled: false, onClose: false, onLaunch: false, clickTrayToShowQuickAssistant: false }
    )
  }

  const updateTrayOnClose = (isTrayOnClose: boolean) => {
    void setTrayPreferences(isTrayOnClose && !tray ? { enabled: true, onClose: true } : { onClose: isTrayOnClose })
  }

  const updateLaunchToTray = (isLaunchToTray: boolean) => {
    void setTrayPreferences(isLaunchToTray && !tray ? { enabled: true, onLaunch: true } : { onLaunch: isLaunchToTray })
  }

  const isProxyTestAction = (event: FocusEvent<HTMLInputElement>) =>
    event.relatedTarget instanceof Node && proxyTestButtonRef.current?.contains(event.relatedTarget)

  const saveProxyUrl = () => {
    if (proxyUrl && !isValidProxyUrl(proxyUrl)) {
      toast.error(t('message.error.invalid.proxy.url'))
      return
    }

    void _setProxyUrl(proxyUrl)
  }

  const onSetProxyUrl = (event: FocusEvent<HTMLInputElement>) => {
    if (isProxyTestAction(event)) {
      pendingProxyPreferenceSave.current = saveProxyUrl
      return
    }

    saveProxyUrl()
  }

  const saveProxyBypassRules = () => {
    void _setProxyBypassRules(proxyBypassRules)
  }

  const onSetProxyBypassRules = (event: FocusEvent<HTMLInputElement>) => {
    if (isProxyTestAction(event)) {
      pendingProxyPreferenceSave.current = saveProxyBypassRules
      return
    }

    saveProxyBypassRules()
  }

  const updateProxyTestInput = (nextInput: typeof proxyTestInput.current) => {
    proxyTestInput.current = nextInput
    proxyTestGeneration.current += 1
    setProxyTestLoading(false)
    setProxyTestResult(null)
  }

  const handleProxyTest = async () => {
    pendingProxyPreferenceSave.current = null
    const input = { ...proxyTestInput.current }
    const generation = ++proxyTestGeneration.current
    const isCurrent = () =>
      generation === proxyTestGeneration.current &&
      input.mode === proxyTestInput.current.mode &&
      input.url === proxyTestInput.current.url &&
      input.bypassRules === proxyTestInput.current.bypassRules

    setProxyTestLoading(true)
    setProxyTestResult(null)
    try {
      const result = await ipcApi.request('proxy.test_connection', input)
      if (isCurrent()) setProxyTestResult(result)
    } catch (error) {
      if (isCurrent()) toast.error(formatErrorMessage(error))
    } finally {
      if (isCurrent()) setProxyTestLoading(false)
    }
  }

  const getProxyTestRouteLabel = (route: OutputFor<'proxy.test_connection'>['route']) => {
    switch (route) {
      case 'proxy':
        return t('settings.proxy.test.route.proxy')
      case 'bypassed':
        return t('settings.proxy.test.route.bypassed')
      case 'direct':
        return t('settings.proxy.test.route.direct')
      case 'fallback':
        return t('settings.proxy.test.route.fallback')
    }
  }

  const getProxyTestErrorLabel = (error: NonNullable<OutputFor<'proxy.test_connection'>['error']>) => {
    switch (error) {
      case 'invalid_config':
        return t('settings.proxy.test.error.invalid_config')
      case 'authentication_required':
        return t('settings.proxy.test.error.authentication_required')
      case 'timeout':
        return t('settings.proxy.test.error.timeout')
      case 'unreachable':
        return t('settings.proxy.test.error.unreachable')
      case 'http_error':
        return t('settings.proxy.test.error.http_error')
      case 'connection_failed':
        return t('settings.proxy.test.error.connection_failed')
    }
  }

  const getProxyTestDescription = () => {
    if (!proxyTestResult) {
      return null
    }

    const values = {
      target: proxyTestResult.target,
      route: getProxyTestRouteLabel(proxyTestResult.route),
      reason: proxyTestResult.error ? getProxyTestErrorLabel(proxyTestResult.error) : ''
    }

    return proxyTestResult.success ? t('settings.proxy.test.success', values) : t('settings.proxy.test.failure', values)
  }

  const handleHardwareAccelerationChange = async (checked: boolean) => {
    const confirmed = await popup.confirm({
      title: t('settings.hardware_acceleration.confirm.title'),
      content: checked
        ? t('settings.hardware_acceleration.confirm.content_disable')
        : t('settings.hardware_acceleration.confirm.content_enable'),
      okText: t('common.confirm'),
      cancelText: t('common.cancel'),
      centered: true
    })
    if (!confirmed) return

    try {
      await setDisableHardwareAcceleration(checked)
    } catch (error) {
      toast.error(formatErrorMessage(error))
      throw error
    }

    setTimeoutTimer(
      'handleHardwareAccelerationChange',
      () => {
        void ipcApi.request('app.relaunch')
      },
      500
    )
  }

  const saveDeveloperSettings = async (save: () => Promise<void>) => {
    if (developerSettingsSaving.current) return
    developerSettingsSaving.current = true
    setIsSavingDeveloperSettings(true)
    try {
      await save()
    } catch (error) {
      toast.error(formatErrorMessage(error))
    } finally {
      developerSettingsSaving.current = false
      setIsSavingDeveloperSettings(false)
    }
  }

  const handleRemoteDebuggingChange = (checked: boolean) =>
    saveDeveloperSettings(() => setRemoteDebuggingEnabled(checked))

  const handleDeveloperModeChange = (checked: boolean) =>
    saveDeveloperSettings(async () => {
      if (!checked) await setRemoteDebuggingEnabled(false)
      await setEnableDeveloperMode(checked)
    })

  const handleRemoteDebuggingPortChange = async (port: number | null) => {
    if (port === null || !Number.isInteger(port) || port < 1 || port > 65534) {
      toast.error(t('settings.developer.cdp.invalid_port'))
      return
    }
    try {
      await setRemoteDebuggingPort(port)
    } catch (error) {
      toast.error(formatErrorMessage(error))
    }
  }

  const onSelectLanguage = (value: string) => {
    if (!isAppLanguage(value)) return

    void i18n.changeLanguage(value)
    void setLanguage(value)
  }

  return (
    <SettingsContentColumn theme={theme}>
      <SettingsPageHeader
        title={t('settings.general.common.title')}
        description={t('settings.general.common.description')}
        className="mb-5"
      />
      <SettingGroup theme={theme} variant="plain" className={cn(settingsFlatGroupClassName, 'mt-6')}>
        <SettingTitle role="heading" aria-level={2}>
          {t('common.language')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-display-language" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.general.interface_language')}</SettingRowTitle>
          <Select value={displayLanguage} onValueChange={onSelectLanguage}>
            <SelectTrigger
              size="sm"
              className={settingsFlatFieldClassName}
              aria-label={appLanguageOptions.find((lang) => lang.value === displayLanguage)?.label}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="text-sm">
              {appLanguageOptions.map((lang) => (
                <SelectItem className="text-sm" key={lang.value} value={lang.value}>
                  <Flex className="items-center gap-2">
                    <span role="img" aria-label={lang.flag}>
                      {lang.flag}
                    </span>
                    {lang.label}
                  </Flex>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.general.sections.startup')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-launch-onboot" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.launch.onboot')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.launch.onboot')}
            checked={launchOnBoot}
            onCheckedChange={(checked) => void setLaunchOnBoot(checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-tray-show" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.tray.show')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.tray.show')}
            checked={tray}
            onCheckedChange={(checked) => updateTray(checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-launch-totray" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.launch.totray')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.launch.totray')}
            checked={launchToTray}
            onCheckedChange={(checked) => updateLaunchToTray(checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-tray-onclose" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.tray.onclose')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.tray.onclose')}
            checked={trayOnClose}
            onCheckedChange={(checked) => updateTrayOnClose(checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.general.sections.network')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-proxy-mode" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.proxy.mode.title')}</SettingRowTitle>
          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            <Button
              ref={proxyTestButtonRef}
              className="h-8"
              type="button"
              variant="outline"
              size="sm"
              loading={proxyTestLoading}
              aria-busy={proxyTestLoading}
              onBlur={() => {
                const savePreference = pendingProxyPreferenceSave.current
                pendingProxyPreferenceSave.current = null
                savePreference?.()
              }}
              onClick={() => void handleProxyTest()}>
              {t('settings.proxy.test.action')}
            </Button>
            <Select
              value={storeProxyMode}
              onValueChange={(mode) => {
                if (mode !== 'system' && mode !== 'custom' && mode !== 'none') return
                updateProxyTestInput({ ...proxyTestInput.current, mode })
                void setProxyMode(mode)
              }}>
              <SelectTrigger
                size="sm"
                className={settingsFlatFieldClassName}
                aria-label={t('settings.proxy.mode.title')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                {proxyModeOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </SettingRow>
        {proxyTestResult && (
          <SettingDescription role="status" className="mt-1.5 leading-5">
            {getProxyTestDescription()}
          </SettingDescription>
        )}
        {storeProxyMode === 'custom' && (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <SettingRowTitle>{t('settings.proxy.address')}</SettingRowTitle>
              <Input
                spellCheck={false}
                placeholder="socks5://127.0.0.1:6153"
                value={proxyUrl}
                onChange={(e) => {
                  setProxyUrl(e.target.value)
                  updateProxyTestInput({ ...proxyTestInput.current, url: e.target.value })
                }}
                className={cn(settingsFlatFieldClassName, 'h-8 text-right')}
                onBlur={onSetProxyUrl}
                type="url"
              />
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <SettingRowTitle>
                <span>{t('settings.proxy.bypass')}</span>
                <HelpTooltip content={t('settings.proxy.tip')} placement="right" />
              </SettingRowTitle>
              <Input
                spellCheck={false}
                placeholder={defaultByPassRules}
                value={proxyBypassRules}
                onChange={(e) => {
                  setProxyBypassRules(e.target.value)
                  updateProxyTestInput({ ...proxyTestInput.current, bypassRules: e.target.value })
                }}
                className={cn(settingsFlatFieldClassName, 'h-8 text-right')}
                onBlur={onSetProxyBypassRules}
              />
            </SettingRow>
          </>
        )}
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-allow-private-network" className="scroll-mt-6">
          <SettingRowTitle>
            <span>{t('settings.fetch.allow_private_network')}</span>
            <HelpTooltip content={t('settings.fetch.allow_private_network_tip')} placement="right" />
          </SettingRowTitle>
          <Switch
            aria-label={t('settings.fetch.allow_private_network')}
            checked={allowPrivateNetworkFetch}
            onCheckedChange={(checked) => void setAllowPrivateNetworkFetch(checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.general.sections.runtime')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-hardware-acceleration" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.hardware_acceleration.title')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.hardware_acceleration.title')}
            checked={disableHardwareAcceleration}
            onCheckedChange={handleHardwareAccelerationChange}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-prevent-sleep-when-busy" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.power.prevent_sleep_when_busy')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.power.prevent_sleep_when_busy')}
            checked={preventSleepWhenBusy}
            onCheckedChange={(checked) => void setPreventSleepWhenBusy(checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-tool-approval-timeout" className="scroll-mt-6 items-start gap-6">
          <div className="min-w-0 flex-1">
            <SettingRowTitle>{t('settings.runtime.approval_timeout.label')}</SettingRowTitle>
            <SettingDescription className="mt-1.5 leading-5">
              {t('settings.runtime.approval_timeout.description')}
            </SettingDescription>
          </div>
          <Select
            value={String(normalizedApprovalTimeout)}
            onValueChange={(value) => {
              const parsed = Number.parseInt(value, 10)
              if (Number.isNaN(parsed)) return
              void setApprovalIdleTimeoutMinutes(normalizeApprovalIdleTimeoutMinutes(parsed)).catch((error) => {
                toast.error(formatErrorMessage(error))
              })
            }}>
            <SelectTrigger
              size="sm"
              className={cn(settingsFlatFieldClassName, 'shrink-0')}
              aria-label={t('settings.runtime.approval_timeout.label')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end" className={settingsSelectContentClassName}>
              {approvalTimeoutOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-stream-idle-timeout" className="scroll-mt-6 items-start gap-6">
          <div className="min-w-0 flex-1">
            <SettingRowTitle>{t('settings.runtime.stream_idle_timeout.label')}</SettingRowTitle>
            <SettingDescription className="mt-1.5 leading-5">
              {t('settings.runtime.stream_idle_timeout.description')}
            </SettingDescription>
          </div>
          <Select
            value={String(normalizedStreamIdleTimeout)}
            onValueChange={(value) => {
              const parsed = Number.parseInt(value, 10)
              if (Number.isNaN(parsed)) return
              void setStreamIdleTimeoutMinutes(normalizeStreamIdleTimeoutMinutes(parsed)).catch((error) => {
                toast.error(formatErrorMessage(error))
              })
            }}>
            <SelectTrigger
              size="sm"
              className={cn(settingsFlatFieldClassName, 'shrink-0')}
              aria-label={t('settings.runtime.stream_idle_timeout.label')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end" className={settingsSelectContentClassName}>
              {streamIdleTimeoutOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <ContextManagementSettings />
      <DefaultMcpServersSettings />
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2} className="justify-start gap-1.5">
          {t('settings.general.sections.retry')} <HelpTooltip content={t('settings.models.retry.description')} />
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-retry-enabled" className="scroll-mt-6">
          <SettingRowTitle>
            {t('settings.general.retry.enabled')}
            <HelpTooltip content={t('settings.models.retry.tooltip')} />
          </SettingRowTitle>
          <Switch
            checked={retryEnabled}
            onCheckedChange={(checked) => void setRetryEnabled(checked)}
            aria-label={t('settings.general.retry.enabled')}
          />
        </SettingRow>
        <SettingDivider />
        <SettingRow>
          <div className="min-w-0 flex-1">
            <SettingRowTitle>{t('settings.models.retry.image_max_attempts')}</SettingRowTitle>
            <SettingDescription className="mt-1.5 leading-5">
              {t('settings.models.retry.image_max_attempts_description')}
            </SettingDescription>
          </div>
          <div className="w-[220px] shrink-0">
            <InputNumber
              min={0}
              max={10}
              step={1}
              className="h-8 rounded-lg px-2.5"
              aria-label={t('settings.models.retry.image_max_attempts')}
              value={imageRetryMaxAttempts}
              onBlur={(value) => void setImageRetryMaxAttempts(value ?? 2)}
            />
          </div>
        </SettingRow>
        {retryEnabled && (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <SettingRowTitle>{t('settings.models.retry.max_attempts')}</SettingRowTitle>
              <div className={settingsControlClasses.compact}>
                <InputNumber
                  min={1}
                  max={10}
                  step={1}
                  className="h-8 rounded-lg px-2.5 text-right"
                  aria-label={t('settings.models.retry.max_attempts')}
                  value={retryMaxAttempts}
                  onBlur={(value) => void setRetryMaxAttempts(value ?? 1)}
                />
              </div>
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <SettingRowTitle>{t('settings.models.retry.backoff')}</SettingRowTitle>
              <Switch
                checked={retryBackoffEnabled}
                onCheckedChange={(checked) => void setRetryBackoffEnabled(checked)}
                aria-label={t('settings.models.retry.backoff')}
              />
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow className="gap-6">
              <div className="min-w-0 flex-1">
                <SettingRowTitle className="flex items-center gap-1.5">
                  {t('settings.models.retry.fallback_models')}{' '}
                  <HelpTooltip content={t('settings.models.retry.fallback_models_description')} />
                </SettingRowTitle>
              </div>
              <div className={`flex min-w-0 items-center ${settingsControlClasses.model}`}>
                <ModelSelector
                  multiple={true}
                  selectionType="id"
                  value={retryFallbackModelIds}
                  onSelect={(modelIds) => void setRetryFallbackModelIds(modelIds)}
                  filter={fallbackModelFilter}
                  trigger={
                    <Button
                      type="button"
                      variant="outline"
                      aria-invalid={hasInvalidRetryFallbackModels || undefined}
                      className={cn(
                        'h-8 min-w-0 flex-1 justify-between px-2.5 text-left font-normal',
                        hasInvalidRetryFallbackModels &&
                          'aria-expanded:border-error-border aria-expanded:ring-error/20 aria-invalid:border-error-border aria-invalid:ring-error/20 dark:aria-expanded:ring-error/40 dark:aria-invalid:ring-error/40'
                      )}>
                      <span className="min-w-0 flex-1 truncate">{retryFallbackModelsTriggerLabel}</span>
                      <ChevronDown size={14} className="shrink-0 text-muted-foreground" />
                    </Button>
                  }
                />
              </div>
            </SettingRow>
          </>
        )}
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.general.sections.agent')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-agent-language" className="scroll-mt-6 gap-x-6">
          <SettingRowTitle>
            {t('settings.agent.language.label')}
            <HelpTooltip content={t('settings.agent.language.description')} />
          </SettingRowTitle>
          <div className="w-[456px] max-w-full min-w-0">
            <AgentLanguageField
              className="grid-cols-[repeat(auto-fit,minmax(min(100%,224px),1fr))] [&>:is(button,input)]:h-8 [&>input]:text-right"
              value={agentLanguage}
              onChange={(next) => void setAgentLanguage(next)}
              nullOptionLabel={t('settings.agent.language.follow_conversation')}
              customPlaceholder={t('settings.agent.language.custom_placeholder')}
              comboLabel={t('settings.agent.language.combo_label')}
              inputLabel={t('settings.agent.language.custom_label')}
            />
          </div>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-prompt-prediction" className="scroll-mt-6 flex-nowrap">
          <SettingRowTitle className="flex items-center gap-1.5">
            <span id="prompt-prediction-title">{t('agent.input.suggestions.label')}</span>
            <HelpTooltip content={t('agent.input.suggestions.hint')} />
          </SettingRowTitle>
          <Switch
            checked={promptSuggestions}
            onCheckedChange={(checked) => void setPromptSuggestions(checked)}
            aria-labelledby="prompt-prediction-title"
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-commit-attribution" className="scroll-mt-6 flex-nowrap">
          <div className="min-w-0 flex-1">
            <SettingRowTitle className="flex items-center gap-1.5">
              <span id="commit-attribution-title">{t('settings.general.commit_attribution.title')}</span>
              <HelpTooltip content={t('settings.general.commit_attribution.description')} />
            </SettingRowTitle>
          </div>
          <Switch
            checked={commitAttribution}
            onCheckedChange={(checked) => void setCommitAttribution(checked)}
            aria-labelledby="commit-attribution-title"
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.general.sections.developer')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-enable-developer-mode" className="scroll-mt-6">
          <SettingRowTitle>
            <span>{t('settings.developer.enable_developer_mode')}</span>
            <HelpTooltip content={t('settings.developer.help')} />
          </SettingRowTitle>
          <Switch
            checked={enableDeveloperMode}
            disabled={isSavingDeveloperSettings}
            onCheckedChange={(checked) => void handleDeveloperModeChange(checked)}
            aria-label={t('settings.developer.enable_developer_mode')}
          />
        </SettingRow>
        {enableDeveloperMode && (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow id="setting-general-remote-debugging" className="scroll-mt-6 items-start gap-6">
              <div className="min-w-0 flex-1">
                <SettingRowTitle>{t('settings.developer.cdp.title')}</SettingRowTitle>
                <SettingDescription className="mt-1.5 leading-5">
                  {t('settings.developer.cdp.description', { address: `127.0.0.1:${remoteDebuggingPort}` })}
                </SettingDescription>
              </div>
              <Switch
                checked={remoteDebuggingEnabled}
                disabled={isSavingDeveloperSettings}
                onCheckedChange={(checked) => void handleRemoteDebuggingChange(checked)}
                aria-label={t('settings.developer.cdp.title')}
              />
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow id="setting-general-remote-debugging-port" className="scroll-mt-6">
              <SettingRowTitle>{t('settings.developer.cdp.port')}</SettingRowTitle>
              <div className={settingsControlClasses.compact}>
                <InputNumber
                  value={remoteDebuggingPort}
                  className="h-8 text-right"
                  disabled={!remoteDebuggingEnabled || isSavingDeveloperSettings}
                  aria-label={t('settings.developer.cdp.port')}
                  onBlur={handleRemoteDebuggingPortChange}
                />
              </div>
            </SettingRow>
          </>
        )}
        {enableDeveloperMode && clientId ? (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow className="gap-3">
              <SettingRowTitle>{t('settings.developer.client_id')}</SettingRowTitle>
              <div className="flex min-w-0 items-center gap-2">
                <span className="text-right font-mono text-xs break-all text-foreground-tertiary select-text">
                  {clientId}
                </span>
                <CopyButton textToCopy={clientId} successFeedback="icon" className="size-8 justify-center" />
              </div>
            </SettingRow>
          </>
        ) : null}
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-general-debug-tools" className="scroll-mt-6">
          <SettingRowTitle id={`${developerActionId}-debug`}>
            <Bug aria-hidden="true" className="size-4 text-muted-foreground" />
            {t('settings.about.debug.title')}
          </SettingRowTitle>
          <Button
            size="sm"
            variant="outline"
            className="ml-auto min-h-8"
            aria-describedby={`${developerActionId}-debug`}
            onClick={() => void ipcApi.request('system.toggle_dev_tools')}>
            {t('settings.about.debug.open')}
          </Button>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </SettingsContentColumn>
  )
}

export default GeneralSettings
