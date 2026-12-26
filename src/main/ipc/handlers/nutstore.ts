import { decryptToken, getDirectoryContents, getNutstoreSSOUrl } from '@main/services/nutstore/NutstoreService'
import type { nutstoreRequestSchemas } from '@shared/ipc/schemas/nutstore'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const nutstoreHandlers: IpcHandlersFor<typeof nutstoreRequestSchemas> = {
  'nutstore.get_sso_url': () => getNutstoreSSOUrl(),
  'nutstore.decrypt_token': (token) => decryptToken(token),
  'nutstore.get_directory_contents': ({ token, path }) => getDirectoryContents(token, path)
}
