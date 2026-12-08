import { application } from '@application'
import { getGatewayModelCatalog } from '@main/features/apiGateway/utils/models'
import type { apiGatewayRequestSchemas } from '@shared/ipc/schemas/apiGateway'
import type { IpcHandlersFor } from '@shared/ipc/types'
import type { ApiGatewayRuntimeAddress, ApiGatewayStatusResult, ApiGatewayStopResult } from '@shared/types/apiGateway'

/**
 * API-gateway handlers delegating to the ApiGatewayService lifecycle service. Each service method
 * throws on failure; stop also returns whether shutdown completed or is deferred by a lease.
 */
async function toStatusResult(action: () => Promise<ApiGatewayRuntimeAddress>): Promise<ApiGatewayStatusResult> {
  try {
    const address = await action()
    return { success: true, address }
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

export const apiGatewayHandlers: IpcHandlersFor<typeof apiGatewayRequestSchemas> = {
  'api_gateway.get_runtime_address': async () => application.get('ApiGatewayService').getRuntimeAddress(),
  'api_gateway.start': () => toStatusResult(() => application.get('ApiGatewayService').start()),
  'api_gateway.stop': stopGateway,
  'api_gateway.restart': () => toStatusResult(() => application.get('ApiGatewayService').restart()),
  'api_gateway.lan.set_enabled': ({ enabled }) => application.get('ApiGatewayService').setLanEnabled(enabled),
  'api_gateway.lan_http.set_enabled': ({ enabled }) => application.get('ApiGatewayService').setLanHttpEnabled(enabled),
  'api_gateway.lan_http.addresses': () => application.get('ApiGatewayService').getLanHttpAddresses(),
  'api_gateway.models': async () =>
    (await getGatewayModelCatalog()).map(({ apiModel: { id, owned_by }, name }) => ({ id, owned_by, name })),
  'api_gateway.remote.list_address_options': async () =>
    (await application.get('ApiGatewayService').getRemoteEndpoint()).addressOptions,
  'api_gateway.remote.create_invitation': () => application.get('ApiGatewayService').createRemoteInvitation(),
  'api_gateway.remote.list_claims': async () => application.get('RemoteAccessService').pendingClaims(),
  'api_gateway.remote.decide_pairing': async ({ claimId, capabilities }) =>
    application.get('RemoteAccessService').decidePairing(claimId, capabilities)
}
