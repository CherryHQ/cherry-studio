import { MASKED_VAULT_SECRET, isVaultRef } from '@shared/utils/vault'
export function maskSecret(value: string, hint?: string | null) {
  return !value ? value : isVaultRef(value) ? (hint ?? MASKED_VAULT_SECRET) : formatMaskedHint(value)
}

export function formatMaskedHint(secret: string): string {
  return secret.length >= 12 ? MASKED_VAULT_SECRET + secret.slice(-4) : MASKED_VAULT_SECRET
}
