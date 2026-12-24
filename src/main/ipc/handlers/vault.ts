import { application } from '@application'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { vaultRequestSchemas } from '@shared/ipc/schemas/vault'
import type { IpcHandlersFor } from '@shared/ipc/types'

function vaultForWindow(senderId: string | null) {
  if (senderId === null) throw new IpcError(IpcErrorCode.FORBIDDEN_SENDER)
  return application.get('VaultService')
}
export const vaultHandlers: IpcHandlersFor<typeof vaultRequestSchemas> = {
  'vault.status.get': async () => application.get('VaultService').getStatus(),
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
