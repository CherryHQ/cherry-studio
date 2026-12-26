import { application } from '@application'
import { WindowType } from '@main/core/window/types'
import { getGatewayModelCatalog } from '@main/features/apiGateway/utils/models'
import type { apiGatewayRequestSchemas } from '@shared/ipc/schemas/apiGateway'
import type { IpcHandlersFor, WindowId } from '@shared/ipc/types'
import type { ApiGatewayStatusResult, ApiGatewayStopResult } from '@shared/types/apiGateway'

/**
 * API-gateway handlers delegating to the ApiGatewayService lifecycle service. Each service method
 * throws on failure; stop also returns whether shutdown completed or is deferred by a lease.
 */
async function toStatusResult(action: () => Promise<void>): Promise<ApiGatewayStatusResult> {
  try {
    await action()
    return { success: true }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
  }
}

async function stopGateway(): Promise<ApiGatewayStopResult> {
  try {
    const outcome = await application.get('ApiGatewayService').stop()
    return { success: true, outcome }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
  }
}

function isDesktopIdentityRecoveryWindow(senderId: WindowId | null): boolean {
  if (!senderId) return false

  const windowManager = application.get('WindowManager')
  const win = windowManager.getWindow(senderId)
  if (!win || win.isDestroyed()) return false

  const type = windowManager.getWindowType(senderId)
  // Pooled subwindows have no init data until assigned a detached tab.
  return type === WindowType.Main || (type === WindowType.SubWindow && windowManager.getInitData(senderId) !== null)
}

export const apiGatewayHandlers: IpcHandlersFor<typeof apiGatewayRequestSchemas> = {
  'api_gateway.start': () => toStatusResult(() => application.get('ApiGatewayService').start()),
  'api_gateway.stop': stopGateway,
  'api_gateway.restart': () => toStatusResult(() => application.get('ApiGatewayService').restart()),
  'api_gateway.lan.set_enabled': ({ enabled }) => application.get('ApiGatewayService').setLanEnabled(enabled),
  'api_gateway.lan_http.set_enabled': ({ enabled }) => application.get('ApiGatewayService').setLanHttpEnabled(enabled),
  'api_gateway.lan_http.addresses': () => application.get('ApiGatewayService').getLanHttpAddresses(),
  'api_gateway.models': async () =>
    (await getGatewayModelCatalog()).map(({ apiModel: { id, owned_by }, name, legacyId }) => ({
      id,
      owned_by,
      name,
      ...(legacyId !== id ? { legacyId } : {})
    })),
  'api_gateway.remote.recover_identity': (input, { senderId }) => {
    if (!isDesktopIdentityRecoveryWindow(senderId)) {
      throw new Error('Desktop identity recovery requires an active application window')
    }
    return application.get('RemoteAccessService').recoverIdentity(input)
  },
  'api_gateway.remote.list_address_options': async () =>
    (await application.get('ApiGatewayService').getRemoteEndpoint()).addressOptions,
  'api_gateway.remote.create_invitation': () => application.get('ApiGatewayService').createRemoteInvitation(),
  'api_gateway.remote.list_claims': async () => application.get('RemoteAccessService').pendingClaims(),
  'api_gateway.remote.decide_pairing': async ({ claimId, capabilities }) =>
    application.get('RemoteAccessService').decidePairing(claimId, capabilities)
}
