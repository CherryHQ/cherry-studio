import type { Ref } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { preferenceService } from '@data/PreferenceService'
import { preferenceAddress } from '@renderer/utils/vaultCredentials'
import type { SensitivePreferenceScalar } from '@shared/data/preference/vaultPreferences'

import { VaultSecretInput, type SecretInputHandle } from './VaultSecretInput'

export function PreferenceSecretInput({
  ref,
  name,
  label,
  className
}: {
  ref?: Ref<SecretInputHandle>
  name: SensitivePreferenceScalar
  label: string
  className?: string
}) {
  const [saved] = usePreference(name)

  return (
    <VaultSecretInput
      ref={ref}
      label={label}
      saved={typeof saved === 'string' ? saved : undefined}
      address={preferenceAddress(name)}
      className={className}
      onCommit={(value) => preferenceService.set(name, value, { optimistic: false })}
    />
  )
}
