import { lazy, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import { isProviderSettingsListVisibleProvider } from '@renderer/utils/providerSettings'
import { cn } from '@renderer/utils/style'
import type { Provider } from '@shared/data/types/provider'
import { isLoginBasedProvider } from '@shared/utils/provider'

import { ProviderAvatar } from './components/ProviderAvatar'
import { providerListClasses } from './primitives/ProviderSettingsPrimitives'
import { groupProvidersByPreset, orderProvidersByStatus } from './ProviderList'
import { getFancyProviderName } from './utils/providerDisplay'

const ProviderApiSetupDialog = lazy(() => import('./ConnectionSettings/ProviderApiSetupDialog'))

export function MinimalModelConnection({
  providers,
  onClose,
  onOpenProviders
}: {
  providers: readonly Provider[]
  onClose: () => void
  onOpenProviders: () => void
}) {
  const { t } = useTranslation()
  const [providerId, setProviderId] = useState('')
  const [setupProvider, setSetupProvider] = useState<Provider | null>(null)
  const orderedProviders = orderProvidersByStatus(providers.filter(isProviderSettingsListVisibleProvider))
  const options = groupProvidersByPreset(orderedProviders)
    .flatMap((entry) => (entry.kind === 'single' ? [entry.provider] : entry.members))
    .filter((provider) => !provider.authOptional && !isLoginBasedProvider(provider))
    .map((provider) => ({ ...provider, name: getFancyProviderName(provider) }))
  const provider = options.find((option) => option.id === providerId)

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
        <Select value={providerId} onValueChange={setProviderId}>
          <SelectTrigger aria-label={t('settings.provider.title')} className="w-full">
            <SelectValue className="min-w-0" placeholder={t('common.select')} />
          </SelectTrigger>
          <SelectContent>
            {options.map((option) => (
              <SelectItem
                key={option.id}
                value={option.id}
                textValue={option.name}
                aria-label={option.name}
                className={cn(
                  providerListClasses.item,
                  'cursor-pointer pr-10 pl-2.5 focus:bg-muted data-[state=checked]:bg-muted data-[state=checked]:text-foreground *:[span]:last:min-w-0',
                  option.isEnabled &&
                    'before:absolute before:right-3 before:size-1.5 before:rounded-full before:bg-success data-[state=checked]:before:right-8'
                )}>
                <span aria-hidden="true" className="shrink-0">
                  <ProviderAvatar
                    provider={option}
                    size={26}
                    className={providerListClasses.itemAvatar}
                    displayContext="provider-list"
                  />
                </span>
                <span className={providerListClasses.itemLabel}>{option.name}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <DialogFooter>
          <Button variant="ghost" onClick={onOpenProviders}>
            {t('settings.provider.title')}
          </Button>
          <Button
            disabled={!provider}
            onClick={() => {
              if (provider) setSetupProvider(provider)
            }}>
            {t('settings.provider.api_setup.next')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
