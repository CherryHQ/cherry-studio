import { application } from '@application'
import { authorizeTokenDanceApiKey } from '@main/services/tokenDanceOAuth'
import { isClaudeCodeProviderId } from '@shared/data/presets/claudeCode'
import type { oauthRequestSchemas } from '@shared/ipc/schemas/oauth'
import type { IpcHandlersFor } from '@shared/ipc/types'

import { mapOAuthSignInCancellation, runOAuthSignIn } from './oauthSignIn'

const runtime = () => application.get('OAuthRuntimeService')

export const oauthHandlers: IpcHandlersFor<typeof oauthRequestSchemas> = {
  'oauth.sign_in': async ({ providerId, requestId }, ctx) => {
    const { accountId } = await runOAuthSignIn(ctx.senderId, providerId, requestId)
    return { accountId }
  },
  'oauth.sign_in.attach': ({ providerId, requestId }, ctx) =>
    mapOAuthSignInCancellation(runtime().joinActiveSignIn(ctx.senderId, providerId, requestId)),
  'oauth.cancel_sign_in': ({ providerId, requestId }, ctx) =>
    runtime().cancelSignIn(ctx.senderId, providerId, requestId),
  'oauth.sign_in.copy_link': ({ providerId, requestId }, ctx) =>
    runtime().copySignInLink(ctx.senderId, providerId, requestId),
  'oauth.sign_in.reopen_browser': ({ providerId, requestId }, ctx) =>
    runtime().reopenSignInBrowser(ctx.senderId, providerId, requestId),
  'oauth.has_token': ({ providerId }) => runtime().hasToken(providerId),
  'oauth.get_account': ({ providerId }) => runtime().getAccount(providerId),
  'oauth.logout': ({ providerId }) => runtime().logout(providerId),
  'oauth.tokendance.authorize_api_key': () => authorizeTokenDanceApiKey(),
  // External-CLI login probe. `claude-code` is the only provider whose
  // `authMethods` includes `'external-cli'` today; reject anything else rather
  // than silently returning the Claude probe for an unrelated providerId. A
  // second external-cli provider adds a dispatch branch here.
  'oauth.check_external_login': ({ providerId }) => {
    if (!isClaudeCodeProviderId(providerId)) {
      throw new Error(`Unsupported external-cli provider: ${providerId}`)
    }
    return application.get('CodeCliService').checkClaudeLogin()
  }
}
