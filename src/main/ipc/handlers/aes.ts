import { decrypt } from '@main/utils/aes'
import type { aesRequestSchemas } from '@shared/ipc/schemas/aes'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const aesHandlers: IpcHandlersFor<typeof aesRequestSchemas> = {
  'aes.decrypt': async ({ encryptedData, iv, secretKey }) => decrypt(encryptedData, iv, secretKey)
}
