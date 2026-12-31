import { useNavigate } from '@tanstack/react-router'
import { isEmpty } from 'es-toolkit/compat'
import { ArrowRight, List, Loader2, RefreshCw } from 'lucide-react'
import type { FC, MouseEvent } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip,
  HelpTooltip
} from '@cherrystudio/ui'
import { useQuery } from '@data/hooks/useDataApi'
import {
  SettingDivider,
  SettingHelpLink,
  SettingRow,
  SettingRowTitle,
  SettingSubtitle
} from '@renderer/components/SettingsPrimitives'
import { VaultSecretActions } from '@renderer/components/vault/VaultSecretInput'
import type { WebSearchBasicAuthPatch } from '@renderer/hooks/useWebSearch'
import { ipcApi } from '@renderer/ipc'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsSelectContentClassName
} from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { formatApiKeys, joinApiKeyString, splitApiKeyString, withoutTrailingSlash } from '@renderer/utils/api'
import { cn } from '@renderer/utils/style'
import { preferenceAddress, isCredentialPlaceholder } from '@renderer/utils/vaultCredentials'
import {
  getWebSearchProviderApiKeyWebsite,
  getWebSearchProviderDescriptionKey,
  getWebSearchProviderOfficialWebsite,
  type WebSearchProviderMenuEntry
} from '@renderer/utils/webSearchProviderMeta'
import type {
  WebSearchCapability,
  WebSearchProvider,
  WebSearchProviderId,
  WebSearchProviderOverride,
  WebSearchProviderOverrides
} from '@shared/data/preference/preferenceTypes'

import { useWebSearchPersist } from '../hooks/useWebSearchPersist'
import { useWebSearchProviderCheck } from '../hooks/useWebSearchProviderCheck'
import { WebSearchApiKeyListDialog } from './WebSearchApiKeyList'
import { WebSearchProviderOption } from './WebSearchProviderOption'

const fieldGroupClassName = cn(settingsControlClasses.inlineText, 'ml-auto flex items-center gap-2')
const fieldClassName = cn(settingsControlClasses.inlineText, 'ml-auto h-8 text-left')

type SetCapabilityApiHost = (
  providerId: WebSearchProviderId,
  capability: WebSearchCapability,
  apiHost: string
) => Promise<void>

interface Props {
  entry: WebSearchProviderMenuEntry
  entries: WebSearchProviderMenuEntry[]
  providerOverrides: WebSearchProviderOverrides
  sectionTitle: string
  onSetApiKeys: (providerId: WebSearchProviderId, apiKeys: string[]) => Promise<void>
  onSetBasicAuth: (providerId: WebSearchProviderId, patch: WebSearchBasicAuthPatch) => Promise<void>
  onSetCapabilityApiHost: SetCapabilityApiHost
  onSetDefaultProvider: (provider: WebSearchProvider) => Promise<void>
  onUpdateProvider: (providerId: WebSearchProviderId, patch: WebSearchProviderOverride) => Promise<void>
}

function apiKeysToInput(apiKeys: readonly string[]): string {
  return joinApiKeyString(apiKeys)
}

function apiKeysToSignature(apiKeys: readonly string[]): string {
  return apiKeys.join('\n')
}

function normalizeApiKeysInput(value: string): string[] {
  return splitApiKeyString(formatApiKeys(value))
}

function normalizeApiHostInput(value: string): string {
  return withoutTrailingSlash(value.trim())
}

export const WebSearchProviderSetting: FC<Props> = ({
  entry,
  entries,
  onSetApiKeys,
  onSetBasicAuth,
  onSetCapabilityApiHost,
  onSetDefaultProvider,
  onUpdateProvider,
  providerOverrides,
  sectionTitle
}) => {
  const { capability, provider } = entry
  const { t } = useTranslation()
  const navigate = useNavigate()
  const persist = useWebSearchPersist()
  const savedApiKeysInput = useMemo(() => apiKeysToInput(provider.apiKeys), [provider.apiKeys])
  const savedApiKeysSignature = useMemo(() => apiKeysToSignature(provider.apiKeys), [provider.apiKeys])
  const [apiKeysInput, setApiKeysInput] = useState(savedApiKeysInput)
  const [apiKeysBaseline, setApiKeysBaseline] = useState(savedApiKeysSignature)
  const [apiKeyListOpen, setApiKeyListOpen] = useState(false)
  const apiKeysDraft = useMemo(() => normalizeApiKeysInput(apiKeysInput), [apiKeysInput])
  const apiKeysDraftSignature = useMemo(() => apiKeysToSignature(apiKeysDraft), [apiKeysDraft])
  const apiKeysDirty = !!apiKeysDraftSignature && apiKeysDraftSignature !== apiKeysBaseline

  const savedApiHost = entry.providerCapability.apiHost ?? ''
  const [apiHostInput, setApiHostInput] = useState(savedApiHost)
  const [apiHostBaseline, setApiHostBaseline] = useState(savedApiHost)
  const normalizedApiHostInput = useMemo(() => normalizeApiHostInput(apiHostInput), [apiHostInput])
  const apiHostDirty = normalizedApiHostInput !== apiHostBaseline

  const savedSerpApiEngine = provider.id === 'serpapi' ? (provider.engines[0] ?? '') : ''
  const [serpApiEngineDraft, setSerpApiEngineDraft] = useState<string>()
  const serpApiEngineInput = serpApiEngineDraft ?? savedSerpApiEngine
  const normalizedSerpApiEngineInput = serpApiEngineInput.trim()
  const serpApiEngineDirty = provider.id === 'serpapi' && normalizedSerpApiEngineInput !== savedSerpApiEngine

  const savedBasicAuthUsername = provider.basicAuthUsername || ''
  const [passwordVersion, setPasswordVersion] = useState(0)
  const savedBasicAuthPassword = provider.basicAuthPassword || ''
  const [basicAuthUsernameInput, setBasicAuthUsernameInput] = useState(savedBasicAuthUsername)
  const [basicAuthPasswordInput, setBasicAuthPasswordInput] = useState(savedBasicAuthPassword)
  const [basicAuthUsernameBaseline, setBasicAuthUsernameBaseline] = useState(savedBasicAuthUsername)
  const [basicAuthPasswordBaseline, setBasicAuthPasswordBaseline] = useState(savedBasicAuthPassword)
  const normalizedBasicAuthUsernameInput = basicAuthUsernameInput.trim()
  const normalizedBasicAuthPasswordInput = normalizedBasicAuthUsernameInput ? basicAuthPasswordInput.trim() : ''
  const basicAuthUsernameDirty = normalizedBasicAuthUsernameInput !== basicAuthUsernameBaseline
  const basicAuthPasswordDirty =
    Boolean(normalizedBasicAuthPasswordInput) && normalizedBasicAuthPasswordInput !== basicAuthPasswordBaseline

  useEffect(() => {
    if (!apiKeysDirty) {
      setApiKeysInput(savedApiKeysInput)
    }
    setApiKeysBaseline(savedApiKeysSignature)
  }, [apiKeysDirty, savedApiKeysInput, savedApiKeysSignature])

  useEffect(() => {
    if (!apiHostDirty) {
      setApiHostInput(savedApiHost)
    }
    setApiHostBaseline(savedApiHost)
  }, [apiHostDirty, savedApiHost])

  useEffect(() => {
    if (serpApiEngineDraft === savedSerpApiEngine) {
      setSerpApiEngineDraft(undefined)
    }
  }, [savedSerpApiEngine, serpApiEngineDraft])

  useEffect(() => {
    if (!basicAuthUsernameDirty) {
      setBasicAuthUsernameInput(savedBasicAuthUsername)
    }
    setBasicAuthUsernameBaseline(savedBasicAuthUsername)
  }, [basicAuthUsernameDirty, savedBasicAuthUsername])

  useEffect(() => {
    if (!basicAuthPasswordDirty) {
      setBasicAuthPasswordInput(savedBasicAuthPassword)
    }
    setBasicAuthPasswordBaseline(savedBasicAuthPassword)
  }, [basicAuthPasswordDirty, savedBasicAuthPassword])

  const providerCheck = useWebSearchProviderCheck({
    provider,
    capability
  })
  const apiKeyWebsite = getWebSearchProviderApiKeyWebsite(provider.id)
  const officialWebsite = getWebSearchProviderOfficialWebsite(provider.id)
  const usesLlmProviderApiKey = provider.id === 'zhipu'
  const syncsLlmProviderApiKey = provider.id === 'deepseek'
  const { data: llmProviderApiKeyEntries } = useQuery('/providers/:providerId/api-keys', {
    params: { providerId: provider.id },
    query: { enabled: true },
    enabled: syncsLlmProviderApiKey
  })
  const llmProviderApiKeys = useMemo(
    () => llmProviderApiKeyEntries?.keys.filter((item) => item.hasKey && item.isEnabled) ?? [],
    [llmProviderApiKeyEntries]
  )
  const showApiKeySettings =
    provider.type === 'api' && provider.id !== 'fetch' && provider.id !== 'searxng' && provider.id !== 'duckduckgo'
  const showInlineApiKeySettings = showApiKeySettings && !usesLlmProviderApiKey
  const supportsBasicAuth = provider.id === 'searxng'
  const descriptionKey = getWebSearchProviderDescriptionKey(provider.id)
  const showApiKeyCheckButton = showInlineApiKeySettings && providerCheck.canCheck
  const showApiHostCheckButton = !showApiKeyCheckButton && providerCheck.canCheck
  const showApiHostSetting = entry.providerCapability.apiHost !== undefined
  const showApiKeySyncButton = syncsLlmProviderApiKey && llmProviderApiKeys.length > 0

  const commitApiKeysDraft = useCallback(async () => {
    if (!apiKeysDirty) {
      return
    }

    await onSetApiKeys(provider.id, apiKeysDraft)
    setApiKeysInput(apiKeysToInput(apiKeysDraft))
    setApiKeysBaseline(apiKeysDraftSignature)
  }, [apiKeysDirty, apiKeysDraft, apiKeysDraftSignature, onSetApiKeys, provider.id])

  const commitApiHostDraft = useCallback(async () => {
    if (!showApiHostSetting || !apiHostDirty) {
      return
    }

    await onSetCapabilityApiHost(provider.id, capability, normalizedApiHostInput)
    setApiHostInput(normalizedApiHostInput)
    setApiHostBaseline(normalizedApiHostInput)
  }, [apiHostDirty, capability, normalizedApiHostInput, onSetCapabilityApiHost, provider.id, showApiHostSetting])

  const commitBasicAuthDraft = useCallback(async () => {
    if (!basicAuthUsernameDirty && !basicAuthPasswordDirty) {
      return
    }

    await onSetBasicAuth(provider.id, {
      username: normalizedBasicAuthUsernameInput,
      password: normalizedBasicAuthPasswordInput || null
    })
    setBasicAuthUsernameInput(normalizedBasicAuthUsernameInput)
    setPasswordVersion((v) => v + 1)
    setBasicAuthPasswordInput('')
    setBasicAuthUsernameBaseline(normalizedBasicAuthUsernameInput)
    setBasicAuthPasswordBaseline('')
  }, [
    basicAuthPasswordDirty,
    basicAuthUsernameDirty,
    normalizedBasicAuthPasswordInput,
    normalizedBasicAuthUsernameInput,
    onSetBasicAuth,
    provider.id
  ])

  const commitDirtyDrafts = useCallback(async () => {
    const patch: WebSearchProviderOverride = {}

    if (apiKeysDirty) {
      patch.apiKeys = apiKeysDraft
    }

    if (showApiHostSetting && apiHostDirty) {
      patch.capabilities = {
        ...providerOverrides[provider.id]?.capabilities,
        [capability]: {
          ...providerOverrides[provider.id]?.capabilities?.[capability],
          apiHost: normalizedApiHostInput
        }
      }
    }

    if (basicAuthUsernameDirty || basicAuthPasswordDirty) {
      patch.basicAuthUsername = normalizedBasicAuthUsernameInput
      patch.basicAuthPassword = normalizedBasicAuthPasswordInput || null
    }

    if (serpApiEngineDirty) {
      patch.engines = normalizedSerpApiEngineInput ? [normalizedSerpApiEngineInput] : []
    }

    if (isEmpty(patch)) {
      return
    }

    await onUpdateProvider(provider.id, patch)

    if (apiKeysDirty) {
      setApiKeysInput(apiKeysToInput(apiKeysDraft))
      setApiKeysBaseline(apiKeysDraftSignature)
    }
    if (showApiHostSetting && apiHostDirty) {
      setApiHostInput(normalizedApiHostInput)
      setApiHostBaseline(normalizedApiHostInput)
    }
    if (serpApiEngineDirty) {
      setSerpApiEngineDraft((current) =>
        current?.trim() === normalizedSerpApiEngineInput ? normalizedSerpApiEngineInput : current
      )
    }
    if (basicAuthUsernameDirty || basicAuthPasswordDirty) {
      setBasicAuthUsernameInput(normalizedBasicAuthUsernameInput)
      setPasswordVersion((v) => v + 1)
      setBasicAuthPasswordInput('')
      setBasicAuthUsernameBaseline(normalizedBasicAuthUsernameInput)
      setBasicAuthPasswordBaseline('')
    }
  }, [
    apiHostDirty,
    apiKeysDirty,
    apiKeysDraft,
    apiKeysDraftSignature,
    basicAuthPasswordDirty,
    basicAuthUsernameDirty,
    capability,
    normalizedApiHostInput,
    normalizedBasicAuthPasswordInput,
    normalizedBasicAuthUsernameInput,
    normalizedSerpApiEngineInput,
    onUpdateProvider,
    provider.id,
    providerOverrides,
    serpApiEngineDirty,
    showApiHostSetting
  ])

  const openApiKeyList = async (event: MouseEvent<HTMLButtonElement>) => {
    const trigger = event.currentTarget
    const saved = await persist(commitApiKeysDraft, 'Failed to save web search API keys before opening list')
    if (!saved.ok || !trigger.isConnected || trigger.closest('[hidden]')) {
      return
    }

    setApiKeyListOpen(true)
  }

  const syncApiKeysFromLlmProvider = async () => {
    const saved = await persist(
      () => ipcApi.request('web_search.sync_deepseek_keys'),
      'Failed to sync web search API keys from model provider'
    )
    if (!saved.ok) {
      return
    }

    setApiKeysInput('')
    setApiKeysBaseline('')
    toast.success(t('settings.tool.websearch.sync_provider_api_keys_success'))
  }

  const openLlmProviderSettings = () => {
    void navigate({ to: '/settings/provider', search: { id: provider.id } })
  }

  const checkProvider = async () => {
    const saved = await persist(commitDirtyDrafts, 'Failed to save web search provider before check')
    if (saved.ok) {
      await providerCheck.checkProvider()
    }
  }

  const setBasicAuthUsernameDraft = (value: string) => {
    setBasicAuthUsernameInput(value)
    if (value.trim() !== basicAuthUsernameBaseline) {
      setBasicAuthPasswordInput('')
    }
  }

  const selectProvider = (providerId: string) => {
    const selectedProvider = entries.find((item) => item.provider.id === providerId)?.provider

    if (!selectedProvider || selectedProvider.id === provider.id) {
      return
    }

    void persist(() => onSetDefaultProvider(selectedProvider), 'Failed to set default web search provider')
  }

  const checkButton = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="relative h-8"
      disabled={providerCheck.checking}
      aria-busy={providerCheck.checking || undefined}
      aria-label={t('settings.tool.websearch.check')}
      onClick={() => void checkProvider()}>
      <span className={cn(providerCheck.checking && 'invisible')}>{t('settings.tool.websearch.check')}</span>
      {providerCheck.checking && <Loader2 aria-hidden className="absolute size-3.5 animate-spin" />}
    </Button>
  )

  return (
    <>
      <SettingRow>
        <SettingRowTitle>
          {t('models.detail.provider')}
          <HelpTooltip content={t(descriptionKey)} />
          {officialWebsite && (
            <SettingHelpLink
              href={officialWebsite}
              target="_blank"
              rel="noreferrer"
              className="text-muted-foreground text-xs hover:text-foreground">
              {t('settings.provider.oauth.official_website')}
            </SettingHelpLink>
          )}
        </SettingRowTitle>
        <Select value={provider.id} onValueChange={selectProvider}>
          <SelectTrigger size="sm" className={fieldClassName} aria-label={sectionTitle}>
            <SelectValue placeholder={t('settings.tool.websearch.search_provider_placeholder')} />
          </SelectTrigger>
          <SelectContent align="end" className={settingsSelectContentClassName}>
            {entries.map((item) => (
              <SelectItem key={item.key} value={item.provider.id}>
                <WebSearchProviderOption provider={item.provider} />
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
      <SettingDivider className={settingsFlatDividerClassName} />
      {usesLlmProviderApiKey && (
        <>
          <SettingRow>
            <SettingRowTitle>{t('settings.provider.api_key.label')}</SettingRowTitle>
            <Button variant="outline" size="sm" className="ml-auto h-8" onClick={openLlmProviderSettings}>
              <ArrowRight className="size-3.5" />
              {t('navigate.provider_settings')}
            </Button>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
        </>
      )}

      {showInlineApiKeySettings && (
        <>
          <SettingRow>
            <SettingRowTitle>
              {t('settings.provider.api_key.label')}
              {apiKeyWebsite && (
                <SettingHelpLink className="text-xs leading-5" target="_blank" href={apiKeyWebsite}>
                  {t('settings.provider.get_api_key')}
                </SettingHelpLink>
              )}
            </SettingRowTitle>
            <div className={fieldGroupClassName}>
              <Input
                type="password"
                aria-label={t('settings.provider.api_key.label')}
                value={isCredentialPlaceholder(apiKeysInput) ? '' : apiKeysInput}
                placeholder={
                  isCredentialPlaceholder(savedApiKeysInput) ? savedApiKeysInput : t('settings.provider.api_key.label')
                }
                onChange={(e) => setApiKeysInput(e.target.value)}
                onBlur={() => void persist(commitApiKeysDraft, 'Failed to save web search API keys')}
                spellCheck={false}
                className="h-8 flex-1 text-left"
              />
              {showApiKeyCheckButton && checkButton}
              {showApiKeySyncButton && (
                <Tooltip content={t('settings.tool.websearch.sync_provider_api_keys')} delay={500}>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    className="size-8 shrink-0 text-muted-foreground shadow-none hover:text-foreground"
                    aria-label={t('settings.tool.websearch.sync_provider_api_keys')}
                    onClick={() => void syncApiKeysFromLlmProvider()}>
                    <RefreshCw className="size-3.5" />
                  </Button>
                </Tooltip>
              )}
              <Tooltip content={t('settings.provider.api.key.list.open')} delay={500}>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  className="size-8 shrink-0 text-muted-foreground shadow-none hover:text-foreground"
                  aria-label={t('settings.provider.api.key.list.open')}
                  onClick={openApiKeyList}>
                  <List className="size-3.5" />
                </Button>
              </Tooltip>
            </div>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
        </>
      )}

      {showApiHostSetting && (
        <>
          <SettingRow>
            <SettingRowTitle>{t('settings.provider.api_host')}</SettingRowTitle>
            <div className={fieldGroupClassName}>
              <Input
                aria-label={t('settings.provider.api_host')}
                value={apiHostInput}
                placeholder={t('settings.provider.api_host')}
                onChange={(e) => setApiHostInput(e.target.value)}
                onBlur={() => void persist(commitApiHostDraft, 'Failed to save web search API host')}
                className="h-8 flex-1 text-left"
              />
              {showApiHostCheckButton && checkButton}
            </div>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
        </>
      )}

      {provider.id === 'serpapi' && (
        <>
          <SettingRow>
            <Label htmlFor="websearch-serpapi-engine" className="font-normal">
              {t('settings.tool.websearch.engine')}
            </Label>
            <Input
              id="websearch-serpapi-engine"
              className={fieldClassName}
              value={serpApiEngineInput}
              placeholder="google"
              spellCheck={false}
              onChange={(e) => setSerpApiEngineDraft(e.target.value)}
              onBlur={() => void persist(commitDirtyDrafts, 'Failed to save SerpApi search engine')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
        </>
      )}

      {supportsBasicAuth && (
        <>
          <SettingSubtitle className="flex min-h-8 flex-wrap items-center gap-1.5">
            {t('settings.provider.basic_auth.label')}
            <HelpTooltip content={t('settings.provider.basic_auth.tip')} />
          </SettingSubtitle>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow>
            <Label htmlFor="websearch-basic-auth-username" className="font-normal">
              {t('settings.provider.basic_auth.user_name.label')}
            </Label>
            <Input
              id="websearch-basic-auth-username"
              className={fieldClassName}
              value={basicAuthUsernameInput}
              placeholder={t('settings.provider.basic_auth.user_name.tip')}
              onChange={(e) => setBasicAuthUsernameDraft(e.target.value)}
              onBlur={() => void persist(commitBasicAuthDraft, 'Failed to save web search basic auth username')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow>
            <Label
              htmlFor="websearch-basic-auth-password"
              className={cn('font-normal', !normalizedBasicAuthUsernameInput && 'text-foreground-tertiary')}>
              {t('settings.provider.basic_auth.password.label')}
            </Label>
            <Input
              id="websearch-basic-auth-password"
              type="password"
              className={fieldClassName}
              disabled={!normalizedBasicAuthUsernameInput}
              value={isCredentialPlaceholder(basicAuthPasswordInput) ? '' : basicAuthPasswordInput}
              placeholder={
                isCredentialPlaceholder(savedBasicAuthPassword)
                  ? savedBasicAuthPassword
                  : t('settings.provider.basic_auth.password.tip')
              }
              onChange={(e) => setBasicAuthPasswordInput(e.target.value)}
              onBlur={() => void persist(commitBasicAuthDraft, 'Failed to save web search basic auth password')}
            />
            <Button
              className="h-8"
              variant="outline"
              disabled={!savedBasicAuthPassword && !basicAuthPasswordInput}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() =>
                void persist(async () => {
                  await onSetBasicAuth(provider.id, { username: normalizedBasicAuthUsernameInput, password: null })
                  setPasswordVersion((v) => v + 1)
                  setBasicAuthPasswordInput('')
                  setBasicAuthPasswordBaseline('')
                }, 'Failed to clear basic auth password')
              }>
              {t('settings.vault.clear')}
            </Button>
            {savedBasicAuthPassword && (
              <VaultSecretActions
                key={passwordVersion}
                address={preferenceAddress('chat.web_search.provider_overrides', provider.id, 'basicAuthPassword')}
              />
            )}
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
        </>
      )}
      <WebSearchApiKeyListDialog
        providerId={provider.id}
        title={`${provider.name} ${t('settings.provider.api.key.list.title')}`}
        open={apiKeyListOpen}
        onOpenChange={setApiKeyListOpen}
      />
    </>
  )
}
