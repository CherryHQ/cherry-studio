import { Copy, Eye, EyeOff } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input } from '@cherrystudio/ui'
import { useVaultSecretReveal } from '@renderer/hooks/useVaultSecretReveal'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import { type VaultAddress, revealCredential, isCredentialPlaceholder } from '@renderer/utils/vaultCredentials'

type Reveal = ReturnType<typeof useVaultSecretReveal>
export function VaultSecretActions({ address, disabled }: { address: VaultAddress; disabled?: boolean }) {
  const reveal = useVaultSecretReveal(address)
  return (
    <>
      <VaultSecretButtons reveal={reveal} address={address} disabled={disabled} />
      {reveal.plaintext !== undefined && (
        <Input readOnly value={reveal.plaintext} className="min-w-0 flex-1 font-mono" />
      )}
    </>
  )
}
export function VaultSecretButtons({
  reveal,
  address,
  disabled
}: {
  reveal: Reveal
  address?: VaultAddress
  disabled?: boolean
}) {
  const { t } = useTranslation()
  async function copy() {
    if (!address) return
    try {
      await navigator.clipboard.writeText(await revealCredential(address))
    } catch {
      toast.error(t('settings.vault.operationFailed'))
    }
  }
  return (
    <div className="flex items-center gap-1">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        title={t(!reveal.visible ? 'settings.vault.reveal' : 'settings.vault.hide')}
        aria-label={t(!reveal.visible ? 'settings.vault.reveal' : 'settings.vault.hide')}
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={reveal.toggle}>
        {!reveal.visible ? <Eye size={16} /> : <EyeOff size={16} />}
      </Button>
      {address && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          title={t('settings.vault.copy')}
          aria-label={t('settings.vault.copy')}
          disabled={disabled}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void copy()}>
          <Copy size={16} />
        </Button>
      )}
    </div>
  )
}

export function VaultSecretInput({
  label,
  saved,
  address,
  onCommit,
  onDraftChange,
  draftValue,
  className,
  disabled
}: {
  label: string
  saved?: string | boolean | null
  address?: VaultAddress
  onCommit: (value: string | null) => Promise<unknown> | unknown
  onDraftChange?: (value: string) => void
  draftValue?: string
  className?: string
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const value = draftValue ?? draft
  const reveal = useVaultSecretReveal(saved ? address : undefined, value)
  const placeholder =
    typeof saved === 'string' && isCredentialPlaceholder(saved) && saved.startsWith('••')
      ? saved
      : saved
        ? t('settings.vault.secretSet')
        : undefined

  async function commit(value: string | null) {
    if (busy) return
    setBusy(true)
    try {
      await onCommit(value)
      setDraft('')
    } catch {
      toast.error(t('settings.vault.operationFailed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={cn('flex min-w-0 flex-wrap items-center justify-end gap-1.5', className)}>
      <Input
        aria-label={label}
        type={reveal.visible ? 'text' : 'password'}
        readOnly={reveal.plaintext !== undefined}
        autoComplete="new-password"
        spellCheck={false}
        className="h-8 min-w-24 flex-1"
        disabled={disabled || busy}
        value={reveal.plaintext ?? value}
        placeholder={placeholder}
        onChange={(event) => {
          if (onDraftChange) onDraftChange(event.target.value)
          else setDraft(event.target.value)
        }}
        onBlur={() => {
          if (!onDraftChange && value && !isCredentialPlaceholder(value)) {
            void commit(value)
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !onDraftChange) {
            event.preventDefault()
            event.currentTarget.blur()
          }
        }}
      />
      {((address && saved) || value) && (
        <VaultSecretButtons reveal={reveal} address={saved ? address : undefined} disabled={disabled} />
      )}
      <Button
        type="button"
        className="h-8"
        variant="outline"
        aria-label={t('settings.vault.clear') + ' ' + label}
        disabled={disabled || busy || (!saved && !value)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => void commit(null)}>
        {t('settings.vault.clear')}
      </Button>
    </div>
  )
}
