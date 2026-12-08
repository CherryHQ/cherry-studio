export type ApiGatewayConfig = {
  enabled: boolean
  host: string
  port: number
  apiKey: string | null
}

export type ApiGatewayRuntimeAddress = {
  host: string
  port: number
}

/** Result of an API-gateway start/restart IPC call. */
export type ApiGatewayStatusResult =
  | { success: true; address: ApiGatewayRuntimeAddress }
  | { success: false; error: string }

export type ApiGatewayStopOutcome = 'stopped'
export type ApiGatewayStopResult = { success: true; outcome: ApiGatewayStopOutcome } | { success: false; error: string }
