import { lazy, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Combobox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@cherrystudio/ui'
import { isProviderSettingsListVisibleProvider } from '@renderer/utils/providerSettings'
import type { Provider } from '@shared/data/types/provider'
import { isLoginBasedProvider } from '@shared/utils/provider'

import { ProviderAvatar } from './components/ProviderAvatar'
import { providerListClasses } from './primitives/ProviderSettingsPrimitives'
import { groupProvidersByPreset, orderProvidersByStatus } from './ProviderList'
import { getFancyProviderName, matchKeywordsInProvider } from './utils/providerDisplay'

const ProviderApiSetupDialog = lazy(() => import('./ConnectionSettings/ProviderApiSetupDialog'))

export function MinimalModelConnection({
  providers,
  onClose,
  onOpenProviders
}: {
  providers: readonly Provider[]
  onClose: () => void
  onOpenProviders: (providerId?: string) => void
}) {
  const { t } = useTranslation()
  const [providerId, setProviderId] = useState('')
  const [setupProvider, setSetupProvider] = useState<Provider | null>(null)
  const orderedProviders = orderProvidersByStatus(providers.filter(isProviderSettingsListVisibleProvider))
  const options = groupProvidersByPreset(orderedProviders)
    .flatMap((entry) => (entry.kind === 'single' ? [entry.provider] : entry.members))
    .filter((provider) => !provider.authOptional && !isLoginBasedProvider(provider))
    .map((provider) => {
      const label = getFancyProviderName(provider)
      return {
        value: provider.id,
        label,
        provider,
        icon: (
          <span aria-hidden="true">
            <ProviderAvatar
              provider={{ ...provider, name: label }}
              size={26}
              className={providerListClasses.itemAvatar}
              displayContext="provider-list"
            />
          </span>
        )
      }
    })
  const provider = options.find((option) => option.value === providerId)?.provider

  if (setupProvider) {
    return (
      <Suspense fallback={null}>
        <ProviderApiSetupDialog
          providerId={setupProvider.id}
          initialStep={setupProvider.apiKeys.some((key) => key.isEnabled) ? 'models' : 'api-key'}
          onClose={onClose}
        />
      </Suspense>
    )
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('settings.minimal.connect_model')}</DialogTitle>
          <DialogDescription>{t('settings.minimal.connect_model_hint')}</DialogDescription>
        </DialogHeader>
        <Combobox
          value={providerId}
          options={options}
          onChange={(value) => {
            if (typeof value === 'string') setProviderId(value)
          }}
          aria-label={t('settings.provider.title')}
          className="h-9 w-full"
          emptyText={t('common.no_results')}
          placeholder={t('common.select')}
          popoverClassName="w-(--radix-popover-trigger-width)"
          searchPlaceholder={t('settings.provider.search')}
          filterOption={(option, query) =>
            matchKeywordsInProvider(query.toLowerCase().trim().split(/\s+/).filter(Boolean), option.provider)
          }
          renderOption={(option) => (
            <>
              <span className="shrink-0">{option.icon}</span>
              <span className="min-w-0 flex-1 truncate">{option.label}</span>
              {option.provider.isEnabled && (
                <span aria-hidden="true" className="mr-1 size-1.5 shrink-0 rounded-full bg-success" />
              )}
            </>
          )}
        />
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenProviders()}>
            {t('settings.provider.title')}
          </Button>
          <Button
            disabled={!provider}
            onClick={() => {
              if (!provider) return
              if (provider.isEnabled) onOpenProviders(provider.id)
              else setSetupProvider(provider)
            }}>
            {t(provider?.isEnabled ? 'common.open' : 'settings.provider.api_setup.next')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
