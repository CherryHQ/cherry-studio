export const maskedVaultSecret = '••••••••'

export function formatMaskedHint(secret: string): string {
  return secret.length >= 12 ? maskedVaultSecret + secret.slice(-4) : maskedVaultSecret
}
