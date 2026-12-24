import { application } from '@application'
import type { vaultRequestSchemas } from '@shared/ipc/schemas/vault'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const vaultHandlers: IpcHandlersFor<typeof vaultRequestSchemas> = {
  'vault.status.get': async () => application.get('VaultService').getStatus(),
  'vault.secrets.list': async () => application.get('VaultService').listSecrets(),
  'vault.secret.reveal': async ({ partition, secretKey }) => ({
    value: application.get('VaultService').revealSecret(partition, secretKey)
  }),
  'vault.passphrase.set': ({ passphrase, currentPassphrase }) =>
    application.get('VaultService').setPassphrase(passphrase, currentPassphrase),
  'vault.passphrase.remove': () => application.get('VaultService').removePassphrase(),
  'vault.recovery_code.generate': () => application.get('VaultService').generateRecoveryCode(),
  'vault.unlock': ({ secret, kind }) => application.get('VaultService').unlock(secret, kind),
  'vault.reset': () => application.get('VaultService').resetVault()
}
