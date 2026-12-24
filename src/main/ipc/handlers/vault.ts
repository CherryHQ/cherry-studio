import { application } from '@application'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { VaultErrorCode } from '@shared/ipc/errors/vault'
import type { vaultRequestSchemas } from '@shared/ipc/schemas/vault'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const vaultHandlers: IpcHandlersFor<typeof vaultRequestSchemas> = {
  'vault.secret.reveal': async ({ partition, secretKey }, { senderId }) => {
    if (senderId === null) throw new IpcError(VaultErrorCode.VAULT_WINDOW_REQUIRED)
    return { value: application.get('VaultService').revealSecret(partition, secretKey) }
  }
}
