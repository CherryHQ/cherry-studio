import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { type VaultAddress, revealCredential, isCredentialPlaceholder } from '@renderer/utils/vaultCredentials'

export function useVaultSecretReveal(address: VaultAddress | undefined, draft = '', field?: string) {
  const { t } = useTranslation()
  const failureMessage = t('settings.vault.operationFailed')
  const [shown, setShown] = useState<string>()
  const [plaintext, setPlaintext] = useState<string>()
  const saved = !!address && (!draft || isCredentialPlaceholder(draft))
  const partition = address?.partition,
    secretKey = address?.secretKey
  const identity = JSON.stringify([partition, secretKey, field, saved])
  const visible = shown === identity
  useEffect(() => {
    setShown(undefined)
    setPlaintext(undefined)
  }, [partition, secretKey, field, saved])
  useEffect(() => {
    if (!visible || !saved || !partition || !secretKey) return
    let active = true
    const hide = () => {
      active = false
      setShown(undefined)
      setPlaintext(undefined)
    }
    const off = ipcApi.on('vault.status_changed', hide)
    void revealCredential({ partition, secretKey })
      .then((value) => {
        if (!active) return
        const auth = field ? JSON.parse(value) : undefined
        const text = field ? (auth.credentials ?? auth)[field] : value
        if (typeof text !== 'string') throw new Error('Missing credential')
        setPlaintext(text)
      })
      .catch(() => {
        if (active) {
          hide()
          toast.error(failureMessage)
        }
      })
    return () => {
      active = false
      off?.()
    }
  }, [visible, saved, partition, secretKey, field, failureMessage])
  return {
    visible,
    plaintext: visible && saved ? plaintext : undefined,
    toggle: () => {
      setPlaintext(undefined)
      setShown(visible ? undefined : identity)
    },
    hide: () => {
      setPlaintext(undefined)
      setShown(undefined)
    }
  }
}
