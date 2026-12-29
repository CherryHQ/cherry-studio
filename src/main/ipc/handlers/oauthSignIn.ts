import { application } from '@application'
import { OAuthSignInCancelledError, OAuthSignInError } from '@main/services/oauth/errors'
import type { CherryInOAuthContext, CherryInSignInResult } from '@main/services/oauth/runtime/providers/cherryin'
import type { OAuthAccount, OAuthRuntimeProviderContext } from '@main/services/oauth/runtime/types'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { oauthErrorCodes } from '@shared/ipc/errors/oauth'
import type { WindowId } from '@shared/ipc/types'
import type { SystemProviderIds } from '@shared/utils/systemProviderId'

export async function mapOAuthSignInError<T>(request: Promise<T>): Promise<T> {
  try {
    return await request
  } catch (error) {
    if (error instanceof OAuthSignInCancelledError) {
      throw new IpcError(oauthErrorCodes.SIGN_IN_CANCELLED, error.message)
    }
    if (error instanceof OAuthSignInError) throw new IpcError(error.code, error.message, error.data)
    throw error
  }
}

export function runOAuthSignIn(
  senderId: WindowId | null,
  providerId: typeof SystemProviderIds.cherryin,
  requestId: string,
  context?: CherryInOAuthContext
): Promise<CherryInSignInResult>
export function runOAuthSignIn(
  senderId: WindowId | null,
  providerId: string,
  requestId: string,
  context?: OAuthRuntimeProviderContext
): Promise<OAuthAccount>
export async function runOAuthSignIn(
  senderId: WindowId | null,
  providerId: string,
  requestId: string,
  context: OAuthRuntimeProviderContext = {}
): Promise<OAuthAccount> {
  const result = await mapOAuthSignInError(
    application.get('OAuthRuntimeService').signIn(senderId, providerId, requestId, context)
  )

  if (senderId) {
    application.get('MainWindowService').showMainWindow()
  }
  return result
}
