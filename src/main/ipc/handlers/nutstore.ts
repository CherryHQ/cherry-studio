import {
  getNutstoreSSOUrl,
  getSavedNutstoreAccount,
  listSavedNutstoreDirectory
} from '@main/services/nutstore/NutstoreService'
import type { nutstoreRequestSchemas } from '@shared/ipc/schemas/nutstore'
import type { IpcHandlersFor } from '@shared/ipc/types'

export const nutstoreHandlers: IpcHandlersFor<typeof nutstoreRequestSchemas> = {
  'nutstore.get_sso_url': () => getNutstoreSSOUrl(),
  'nutstore.decrypt_token': async () => {
    const account = await getSavedNutstoreAccount()
    return account ? { username: account.username, userid: account.userid } : null
  },
  'nutstore.get_directory_contents': ({ path }) => listSavedNutstoreDirectory(path)
}
