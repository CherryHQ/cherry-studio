import { apiGatewayPairedDeviceService } from '@data/services/ApiGatewayPairedDeviceService'
import type { ApiGatewayPairedDeviceSchemas } from '@shared/data/api/schemas/apiGatewayPairedDevices'
import type { HandlersFor } from '@shared/data/api/types'

export const apiGatewayPairedDeviceHandlers: HandlersFor<ApiGatewayPairedDeviceSchemas> = {
  '/api-gateway/paired-devices': {
    GET: async ({ query }) => apiGatewayPairedDeviceService.list(query)
  },
  '/api-gateway/paired-devices/:id': {
    DELETE: async ({ params, query }) => {
      apiGatewayPairedDeviceService.delete(params.id, query)
      return undefined
    }
  }
}
