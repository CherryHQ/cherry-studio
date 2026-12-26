import { Search, X } from 'lucide-react'
import type { ChangeEvent, KeyboardEvent, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { providerListClasses } from '@renderer/pages/settings/ProviderSettings/primitives/ProviderSettingsPrimitives'

interface ProviderListSearchFieldProps {
  value: string
  disabled: boolean
  onValueChange: (value: string) => void
  /** Optional trailing slot rendered to the right of the input (e.g. filter trigger). */
  trailing?: ReactNode
}

export default function ProviderListSearchField({
  value,
  disabled,
  onValueChange,
  trailing
}: ProviderListSearchFieldProps) {
  const { t } = useTranslation()
  const searchLabel = t('settings.provider.search')

  return (
    <div className={providerListClasses.searchRow}>
      <div className={`${providerListClasses.searchWrap} min-w-0 flex-1`}>
        <Search className={providerListClasses.searchIcon} />
        <input
          value={value}
          aria-label={searchLabel}
          placeholder={searchLabel}
          onChange={(event: ChangeEvent<HTMLInputElement>) => onValueChange(event.target.value)}
          onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              onValueChange('')
            }
          }}
          disabled={disabled}
          className={providerListClasses.searchInput}
        />
        {value ? (
          <button
            type="button"
            aria-label={t('common.clear')}
            disabled={disabled}
            onClick={() => onValueChange('')}
            className={providerListClasses.searchClearButton}>
            <X size={9} />
          </button>
        ) : null}
        {trailing}
      </div>
    </div>
  )
}
