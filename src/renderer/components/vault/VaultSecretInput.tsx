import { Copy, Eye, EyeOff } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input } from '@cherrystudio/ui'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import { type VaultAddress, revealCredential, isCredentialPlaceholder } from '@renderer/utils/vaultCredentials'

export function VaultSecretActions({ address, disabled }: { address: VaultAddress; disabled?: boolean }) {
  const { t } = useTranslation()
  const [revealed, setRevealed] = useState<string>()
  const [busy, setBusy] = useState(false)

  async function act(copy: boolean) {
    if (!copy && revealed !== undefined) {
      setRevealed(undefined)
      return
    }
    setBusy(true)
    try {
      const value = await revealCredential(address)
      if (copy) await navigator.clipboard.writeText(value)
      else setRevealed(value)
    } catch {
      toast.error(t('settings.vault.operationFailed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {revealed !== undefined && (
        <output className="max-w-72 whitespace-pre-wrap break-all rounded-sm bg-background-subtle px-2 py-1 font-mono text-sm">
          {revealed}
        </output>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        title={t(revealed === undefined ? 'settings.vault.reveal' : 'settings.vault.hide')}
        aria-label={t(revealed === undefined ? 'settings.vault.reveal' : 'settings.vault.hide')}
        disabled={busy || disabled}
        onClick={() => void act(false)}>
        {revealed === undefined ? <Eye size={16} /> : <EyeOff size={16} />}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        title={t('settings.vault.copy')}
        aria-label={t('settings.vault.copy')}
        disabled={busy || disabled}
        onClick={() => void act(true)}>
        <Copy size={16} />
      </Button>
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
        type="password"
        autoComplete="new-password"
        spellCheck={false}
        className="h-8 min-w-24 flex-1"
        disabled={disabled || busy}
        value={value}
        placeholder={placeholder}
        onChange={(event) => {
          if (onDraftChange) onDraftChange(event.target.value)
          else setDraft(event.target.value)
        }}
        onBlur={(event) => {
          if (!onDraftChange && event.target.value && !isCredentialPlaceholder(event.target.value)) {
            void commit(event.target.value)
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !onDraftChange) {
            event.preventDefault()
            event.currentTarget.blur()
          }
        }}
      />
      {address && saved && (
        <VaultSecretActions key={address.secretKey + String(saved)} address={address} disabled={disabled} />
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
