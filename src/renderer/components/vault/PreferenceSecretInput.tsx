import { usePreference } from '@data/hooks/usePreference'
import { preferenceService } from '@data/PreferenceService'
import { preferenceAddress } from '@renderer/utils/vaultCredentials'
import type { UnifiedPreferenceKeyType, UnifiedPreferenceType } from '@shared/data/preference/preferenceTypes'

import { VaultSecretInput } from './VaultSecretInput'

export function PreferenceSecretInput<K extends UnifiedPreferenceKeyType>({
  name,
  label,
  className
}: {
  name: K
  label: string
  className?: string
}) {
  const [saved] = usePreference(name)

  return (
    <VaultSecretInput
      label={label}
      saved={typeof saved === 'string' ? saved : undefined}
      address={preferenceAddress(name)}
      className={className}
      onCommit={(value) => preferenceService.set(name, value as UnifiedPreferenceType[K], { optimistic: false })}
    />
  )
}
