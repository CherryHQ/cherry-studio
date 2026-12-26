import * as z from 'zod'

import { directEndpointSchema, relayEndpointSchema, remoteCapabilitiesSchema } from '@cherrystudio/remote-protocol'
import type { ApiGatewayStatusResult, ApiGatewayStopResult } from '@shared/types/apiGateway'

import { defineRoute } from '../define'

/**
 * Start/stop/restart retain their legacy status results; pairing uses the standard IpcApi error channel.
 * Running state and config remain on their data-layer channels.
 */
const statusResultSchema: z.ZodType<ApiGatewayStatusResult> = z.union([
  z.object({ success: z.literal(true) }),
  z.object({ success: z.literal(false), error: z.string() })
])

const stopResultSchema: z.ZodType<ApiGatewayStopResult> = z.union([
  z.object({ success: z.literal(true), outcome: z.literal('stopped') }),
  z.object({ success: z.literal(false), error: z.string() })
])

const addressOptionsSchema = z.array(z.object({ address: z.string(), interfaceName: z.string() }))

export const apiGatewayRequestSchemas = {
  'api_gateway.start': defineRoute({ input: z.void(), output: statusResultSchema }),
  'api_gateway.stop': defineRoute({ input: z.void(), output: stopResultSchema }),
  'api_gateway.restart': defineRoute({ input: z.void(), output: statusResultSchema }),
  'api_gateway.lan.set_enabled': defineRoute({ input: z.object({ enabled: z.boolean() }), output: z.void() }),
  'api_gateway.lan_http.set_enabled': defineRoute({ input: z.object({ enabled: z.boolean() }), output: z.void() }),
  'api_gateway.lan_http.addresses': defineRoute({ input: z.void(), output: z.array(z.string()) }),
  'api_gateway.models': defineRoute({
    input: z.void(),
    output: z.array(
      z.object({ id: z.string(), owned_by: z.string(), name: z.string(), legacyId: z.string().optional() })
    )
  }),
  'api_gateway.remote.recover_identity': defineRoute({
    input: z.discriminatedUnion('action', [
      z.object({ action: z.literal('check') }),
      z.object({ action: z.literal('retry') }),
      z.object({ action: z.literal('reset'), revision: z.uuid() })
    ]),
    output: z.boolean()
  }),
  'api_gateway.remote.list_address_options': defineRoute({ input: z.void(), output: addressOptionsSchema }),
  'api_gateway.remote.create_invitation': defineRoute({
    input: z.void(),
    output: z.object({
      advertisedEndpoint: directEndpointSchema.nullable(),
      endpoints: z.array(directEndpointSchema).max(32),
      relay: relayEndpointSchema.nullable().optional(),
      invitationId: z.string(),
      invitationSecret: z.string(),
      desktopIdentity: z.string(),
      protocolVersions: z.array(z.number()),
      expiresAt: z.string(),
      addresses: z.array(z.string()).max(32),
      addressOptions: addressOptionsSchema,
      port: z.number(),
      hostname: z.string()
    })
  }),
  'api_gateway.remote.list_claims': defineRoute({
    input: z.void(),
    output: z.array(
      z.object({
        claimId: z.string(),
        deviceName: z.string(),
        platform: z.string(),
        capabilities: remoteCapabilitiesSchema,
        verificationCode: z.string(),
        expiresAt: z.string()
      })
    )
  }),
  'api_gateway.remote.decide_pairing': defineRoute({
    input: z.object({ claimId: z.string(), capabilities: remoteCapabilitiesSchema.nullable() }),
    output: z.void()
  })
}

// ── Event: main→renderer pushes (pure types, never parsed) ──
export type ApiGatewayEventSchemas = {
  'api_gateway.remote.pairing_changed': void
  /** Main replaced its single invitation (and any pending claim); panels showing another invitation drop their QR. */
  'api_gateway.remote.invitation_created': { invitationId: string }
}
