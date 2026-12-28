import { useNavigate, useSearch } from '@tanstack/react-router'
import { omit } from 'es-toolkit/compat'
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Spinner } from '@cherrystudio/ui'
import { usePersistCache } from '@data/hooks/useCache'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import type { AppRouter } from '@renderer/types/router'
import { isProviderSettingsListVisibleProvider } from '@renderer/utils/providerSettings'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import type { Provider } from '@shared/data/types/provider'

import type { ProviderApiSetupInitialStep } from './ConnectionSettings/ProviderApiSetupDialog'
import { useProviderDeepLinkImport } from './hooks/useProviderDeepLinkImport'
import { ProviderList } from './ProviderList'
import ProviderSetting from './ProviderSetting'

interface PendingApiSetup {
  providerId: string
  initialStep: ProviderApiSetupInitialStep
}

interface ProviderSettingsContentProps {
  rawProviders: Provider[]
  hasInstalledLocalModels: boolean
}

function ProviderSettingsContent({ rawProviders, hasInstalledLocalModels }: ProviderSettingsContentProps) {
  const search = useSearch<AppRouter, undefined, false>({ strict: false })
  const navigate = useNavigate()
  const [lastSelectedProviderId, setLastSelectedProviderId] = usePersistCache(
    'settings.provider.last_selected_provider_id'
  )
  const [selectedProviderId, setSelectedProviderIdState] = useState<string | undefined>(
    () => lastSelectedProviderId ?? undefined
  )
  const [pendingApiSetup, setPendingApiSetup] = useState<PendingApiSetup | null>(null)
  const setLastSelectedProviderIdRef = useRef(setLastSelectedProviderId)

  const providers = useMemo(() => (Array.isArray(rawProviders) ? rawProviders : []), [rawProviders])
  const visibleProviders = useMemo(
    () => providers.filter((provider) => isProviderSettingsListVisibleProvider(provider, hasInstalledLocalModels)),
    [providers, hasInstalledLocalModels]
  )
  const filterModeHint = search.filter === 'agent' ? 'agent' : undefined

  useEffect(() => {
    setLastSelectedProviderIdRef.current = setLastSelectedProviderId
  }, [setLastSelectedProviderId])

  useEffect(() => {
    const persistedProviderId = lastSelectedProviderId ?? undefined
    setSelectedProviderIdState((currentProviderId) =>
      currentProviderId === persistedProviderId ? currentProviderId : persistedProviderId
    )
  }, [lastSelectedProviderId])

  const setSelectedProviderId = useCallback((providerId: string | undefined) => {
    setPendingApiSetup((current) => (current?.providerId === providerId ? current : null))
    setLastSelectedProviderIdRef.current(providerId ?? null)
    startTransition(() => setSelectedProviderIdState(providerId))
  }, [])

  const handleCustomProviderCreated = useCallback((providerId: string, hasApiKey: boolean) => {
    setPendingApiSetup({ providerId, initialStep: hasApiKey ? 'models' : 'api-key' })
  }, [])

  const handleApiSetupClosed = useCallback((providerId: string) => {
    setPendingApiSetup((current) => (current?.providerId === providerId ? null : current))
  }, [])

  useProviderDeepLinkImport(search.addProviderData, setSelectedProviderId)

  useEffect(() => {
    let shouldConsume = false

    if (search.filter === 'agent') {
      shouldConsume = true
    }

    if (search.id) {
      const provider = visibleProviders.find((item) => item.id === search.id)
      if (provider) {
        setSelectedProviderId(provider.id)
        shouldConsume = true
      } else if (visibleProviders.length > 0) {
        // Loaded and genuinely unknown — degrade to the first like before
        setSelectedProviderId(visibleProviders[0]?.id)
        shouldConsume = true
      } else {
        // Still loading: keep the param until the list resolves, else the
        // selection is consumed with no provider mounted to own it
        return
      }
    }

    if (shouldConsume) {
      const restSearch = omit(search, ['filter', 'id'])
      void navigate({ to: '/settings/provider', search: restSearch, replace: true })
    }
  }, [navigate, search, setSelectedProviderId, visibleProviders])

  useEffect(() => {
    // A pending ?id= deep link owns the initial selection while providers
    // load; the fallback must not race it to visibleProviders[0]
    if (search.id) return
    if (!selectedProviderId && visibleProviders[0]) {
      setSelectedProviderId(visibleProviders[0].id)
      return
    }

    if (selectedProviderId && !visibleProviders.some((provider) => provider.id === selectedProviderId)) {
      setSelectedProviderId(visibleProviders[0]?.id)
    }
  }, [search.id, selectedProviderId, setSelectedProviderId, visibleProviders])

  const selectedProvider = useMemo(
    () => visibleProviders.find((provider) => provider.id === selectedProviderId),
    [selectedProviderId, visibleProviders]
  )

  return (
    <div className="relative flex h-full min-h-0 w-full min-w-0 overflow-hidden">
      <ProviderList
        hasInstalledLocalModels={hasInstalledLocalModels}
        selectedProviderId={selectedProviderId}
        filterModeHint={filterModeHint}
        onSelectProvider={setSelectedProviderId}
        onCustomProviderCreated={handleCustomProviderCreated}
      />
      {selectedProvider && (
        <ProviderSetting
          providerId={selectedProvider.id}
          key={selectedProvider.id}
          initialApiSetupStep={
            pendingApiSetup?.providerId === selectedProvider.id ? pendingApiSetup.initialStep : undefined
          }
          onApiSetupClosed={() => handleApiSetupClosed(selectedProvider.id)}
        />
      )}
    </div>
  )
}

export default function ProviderSettingsPage() {
  const { t } = useTranslation()
  const { providers, hasLoaded, isLoading, error, refetch } = useProviders()
  const { models: installedLocalModels, isLoading: isLoadingLocalModels } = useModels({
    providerId: LOCAL_LLM_PROVIDER_ID
  })

  if (error && !hasLoaded) {
    return (
      <div className="flex h-full w-full items-center justify-center p-6">
        <ErrorNotice
          className="max-w-lg"
          title={t('common.load_failed')}
          action={{ label: t('common.retry'), onClick: () => void refetch() }}
          detail={
            <ErrorDetailAction
              error={error}
              message={t('common.load_failed')}
              source="settings.provider"
              operation="provider.list"
            />
          }
        />
      </div>
    )
  }

  if (isLoading || isLoadingLocalModels) {
    return (
      <div className="flex h-full w-full items-center justify-center p-6">
        <Spinner text={t('common.loading')} />
      </div>
    )
  }

  return <ProviderSettingsContent rawProviders={providers} hasInstalledLocalModels={installedLocalModels.length > 0} />
}
