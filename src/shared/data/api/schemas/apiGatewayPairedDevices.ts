import type { ApiGatewayPairedDevice } from '../../types/apiGatewayPairedDevice'

export type ApiGatewayPairedDeviceSchemas = {
  '/api-gateway/paired-devices': {
    GET: {
      query?: { includeRetired?: boolean }
      response: ApiGatewayPairedDevice[]
    }
  }
  '/api-gateway/paired-devices/:id': {
    DELETE: {
      query?: { retiredOnly?: boolean }
      params: { id: string }
      response: void
    }
  }
}
