import { CherryInOAuthServiceError } from '@main/services/oauth/CherryInOAuthConfig'
import { cherryInOAuthService } from '@main/services/oauth/CherryInOAuthService'
import { OAuthAuthenticationRequiredError } from '@main/services/oauth/errors'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { oauthErrorCodes } from '@shared/ipc/errors/oauth'
import type { cherryinRequestSchemas } from '@shared/ipc/schemas/cherryin'
import type { IpcHandlersFor } from '@shared/ipc/types'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { runOAuthSignIn } from './oauthSignIn'

export const cherryinHandlers: IpcHandlersFor<typeof cherryinRequestSchemas> = {
  'cherryin.sign_in': async ({ requestId, oauthServer, apiHost }, ctx) => {
    const { apiKeys } = await runOAuthSignIn(ctx.senderId, SystemProviderIds.cherryin, requestId, {
      oauthServer,
      apiHost
    })
    return { apiKeys }
  },
  'cherryin.get_balance': async ({ apiHost }) => {
    try {
      return await cherryInOAuthService.getBalance(apiHost)
    } catch (error) {
      if (error instanceof CherryInOAuthServiceError && error.cause instanceof OAuthAuthenticationRequiredError) {
        throw new IpcError(oauthErrorCodes.AUTHENTICATION_REQUIRED, error.cause.message)
      }
      throw error
    }
  },
  'cherryin.logout': ({ apiHost }) => cherryInOAuthService.logout(apiHost)
}
