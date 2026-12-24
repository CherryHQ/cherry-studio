import { application } from '@application'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { VaultErrorCode } from '@shared/ipc/errors/vault'
import type { vaultRequestSchemas } from '@shared/ipc/schemas/vault'
import type { IpcHandlersFor } from '@shared/ipc/types'

function vaultForWindow(senderId: string | null) {
  if (senderId === null) throw new IpcError(VaultErrorCode.VAULT_WINDOW_REQUIRED)
  return application.get('VaultService')
}
export const vaultHandlers: IpcHandlersFor<typeof vaultRequestSchemas> = {
  'vault.status.get': async (_, { senderId }) => vaultForWindow(senderId).getStatus(),
  'vault.secret.reveal': async ({ partition, secretKey }, { senderId }) => ({
    value: vaultForWindow(senderId).revealSecret(partition, secretKey)
  }),
  'vault.passphrase.set': ({ passphrase, currentPassphrase }, { senderId }) =>
    vaultForWindow(senderId).setPassphrase(passphrase, currentPassphrase),
  'vault.passphrase.remove': (_, { senderId }) => vaultForWindow(senderId).removePassphrase(),
  'vault.recovery_code.generate': (_, { senderId }) => vaultForWindow(senderId).generateRecoveryCode(),
  'vault.unlock': ({ secret, kind }, { senderId }) => vaultForWindow(senderId).unlock(secret, kind),
  'vault.reset': (_, { senderId }) => vaultForWindow(senderId).resetVault()
}
