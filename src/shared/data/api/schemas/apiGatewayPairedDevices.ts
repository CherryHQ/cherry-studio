import type { ApiGatewayPairedDevice, ApiGatewayPairedDeviceRename } from '../../types/apiGatewayPairedDevice'

export type ApiGatewayPairedDeviceSchemas = {
  '/api-gateway/paired-devices': {
    GET: {
      query?: { includeRetired?: boolean }
      response: ApiGatewayPairedDevice[]
    }
  }
  '/api-gateway/paired-devices/:id': {
    PATCH: {
      params: { id: string }
      body: ApiGatewayPairedDeviceRename
      response: ApiGatewayPairedDevice
    }
    DELETE: {
      query?: { retiredOnly?: boolean }
      params: { id: string }
      response: void
    }
  }
}
