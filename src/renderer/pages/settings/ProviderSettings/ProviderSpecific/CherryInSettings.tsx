import { ChevronDown } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from '@cherrystudio/ui'
import { useProvider } from '@renderer/hooks/useProvider'
import { fieldClasses } from '@renderer/pages/settings/ProviderSettings/primitives/ProviderSettingsPrimitives'
import { replaceEndpointConfigDomain } from '@renderer/pages/settings/ProviderSettings/utils/providerDisplay'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import { CHERRYIN_OFFERED_HOSTNAMES } from '@shared/utils/cherryin'
import { getProviderHostTopology } from '@shared/utils/providerTopology'

interface CherryInSettingsProps {
  providerId: string
}

const HOST_LABEL_KEYS: Record<string, string> = {
  'open.cherryin.net': 'settings.provider.cherryin.api_host.acceleration',
  'open.cherryin.ai': 'settings.provider.cherryin.api_host.international'
}

const API_HOST_OPTIONS = CHERRYIN_OFFERED_HOSTNAMES.map((hostname) => ({
  value: hostname,
  labelKey: HOST_LABEL_KEYS[hostname] ?? hostname,
  description: hostname
}))

const CherryInSettings: FC<CherryInSettingsProps> = ({ providerId }) => {
  const { provider, updateProvider } = useProvider(providerId)
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)

  const currentHost = useMemo(() => {
    // Use the primary endpoint's host: registry merge order is not stable, and a
    // non-default endpoint (e.g. anthropic-messages) may list a custom host first.
    const primaryBaseUrl = getProviderHostTopology(provider).primaryBaseUrl
    if (!primaryBaseUrl) return API_HOST_OPTIONS[0].value
    try {
      return new URL(primaryBaseUrl).hostname
    } catch {
      return API_HOST_OPTIONS[0].value
    }
  }, [provider])

  const handleHostChange = useCallback(
    async (value: string) => {
      setOpen(false)
      const newEndpointConfigs = replaceEndpointConfigDomain(provider?.endpointConfigs, value)
      try {
        await updateProvider({ endpointConfigs: newEndpointConfigs })
      } catch {
        toast.error(t('settings.provider.save_failed'))
      }
    },
    [provider?.endpointConfigs, t, updateProvider]
  )

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        className={cn(
          fieldClasses.inputGroupBlock,
          'group cursor-pointer justify-between text-left focus-visible:border-ring'
        )}>
        <span
          className={cn(
            fieldClasses.input,
            'block min-h-[1.25em] min-w-0 flex-1 truncate bg-transparent py-0 font-mono tabular-nums'
          )}>
          {currentHost}
        </span>
        <ChevronDown
          size={12}
          className="ml-2 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
          aria-hidden
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={4} className="w-(--radix-dropdown-menu-trigger-width)">
        <DropdownMenuRadioGroup value={currentHost} onValueChange={(value) => void handleHostChange(value)}>
          {API_HOST_OPTIONS.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value} className="items-start py-1.5">
              <div className="min-w-0">
                <div className="truncate">{t(option.labelKey)}</div>
                <div className="truncate font-mono text-xs text-foreground-tertiary tabular-nums">
                  {option.description}
                </div>
              </div>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export default CherryInSettings
