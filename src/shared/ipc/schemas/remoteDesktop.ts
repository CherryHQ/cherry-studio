import * as z from 'zod'

import { agentMethods, type AgentProjection } from '@cherrystudio/remote-protocol/agent'

import { defineRoute } from '../define'

const host = z.object({ connectionId: z.uuid() })
const session = host.extend({ sessionId: z.string(), viewId: z.uuid() })
const profile = host.extend({
  name: z.string(),
  status: z.enum(['connecting', 'offline', 'incompatible', 'reauth', 'direct', 'relay']),
  models: z.boolean(),
  uploads: z.boolean()
})
const claim = z.object({
  hostName: z.string(),
  claimId: z.string(),
  verificationCode: z.string(),
  expiresAt: z.string()
})
export type DesktopProfile = z.infer<typeof profile>
export type DesktopClaim = z.infer<typeof claim>
export type RemoteDesktopEventSchemas = {
  'remote_desktop.status_changed': void
  'remote_desktop.pairing_updated': 'approved' | 'rejected' | 'expired' | 'failed'
  'remote_desktop.session_updated': z.infer<typeof session> & { projection: AgentProjection; checkpoint?: boolean }
}
export const remoteDesktopRequestSchemas = {
  'remote_desktop.list': defineRoute({ input: z.void(), output: z.array(profile) }),
  'remote_desktop.pair_start': defineRoute({
    input: z.object({ code: z.string().max(32768), deviceName: z.string().trim().max(64).optional() }),
    output: claim
  }),
  'remote_desktop.pair_cancel': defineRoute({ input: z.void(), output: z.void() }),
  'remote_desktop.rename': defineRoute({
    input: host.extend({ name: z.string().trim().min(1).max(128) }),
    output: z.void()
  }),
  'remote_desktop.session_subscribe': defineRoute({ input: session, output: z.void() }),
  'remote_desktop.session_unsubscribe': defineRoute({ input: session, output: z.void() }),
  'remote_desktop.upload_file': defineRoute({
    input: host,
    output: z.object({ uploadId: z.string(), filename: z.string() }).nullable()
  }),
  'remote_desktop.connect': defineRoute({ input: host, output: z.void() }),
  'remote_desktop.disconnect': defineRoute({ input: host, output: z.void() }),
  'remote_desktop.remove': defineRoute({ input: host, output: z.void() }),
  'remote_desktop.agents_list': defineRoute({
    input: host.extend({ params: agentMethods['agent.agents.list'].params }),
    output: agentMethods['agent.agents.list'].result
  }),
  'remote_desktop.avatar_read': defineRoute({
    input: host.extend({ params: agentMethods['agent.avatars.read'].params }),
    output: agentMethods['agent.avatars.read'].result
  }),
  'remote_desktop.models_list': defineRoute({
    input: host.extend({ params: agentMethods['agent.models.list'].params }),
    output: agentMethods['agent.models.list'].result
  }),
  'remote_desktop.workspaces_list': defineRoute({
    input: host.extend({ params: agentMethods['agent.workspaces.list'].params }),
    output: agentMethods['agent.workspaces.list'].result
  }),
  'remote_desktop.sessions_list': defineRoute({
    input: host.extend({ params: agentMethods['agent.sessions.list'].params }),
    output: agentMethods['agent.sessions.list'].result
  }),
  'remote_desktop.session_get': defineRoute({
    input: host.extend({ params: agentMethods['agent.sessions.get'].params }),
    output: agentMethods['agent.sessions.get'].result
  }),
  'remote_desktop.commands_get': defineRoute({
    input: host.extend({ params: agentMethods['agent.commands.get'].params }),
    output: agentMethods['agent.commands.get'].result
  }),
  'remote_desktop.session_create': defineRoute({
    input: host.extend({ params: agentMethods['agent.sessions.create'].params }),
    output: agentMethods['agent.sessions.create'].result
  }),
  'remote_desktop.messages_list': defineRoute({
    input: host.extend({ params: agentMethods['agent.messages.list'].params }),
    output: agentMethods['agent.messages.list'].result
  }),
  'remote_desktop.parts_list': defineRoute({
    input: host.extend({ params: agentMethods['agent.parts.list'].params }),
    output: agentMethods['agent.parts.list'].result
  }),
  'remote_desktop.content_read': defineRoute({
    input: host.extend({ params: agentMethods['agent.content.read'].params }),
    output: agentMethods['agent.content.read'].result
  }),
  'remote_desktop.message_send': defineRoute({
    input: host.extend({ params: agentMethods['agent.messages.send'].params }),
    output: agentMethods['agent.messages.send'].result
  }),
  'remote_desktop.execution_cancel': defineRoute({
    input: host.extend({ params: agentMethods['agent.executions.cancel'].params }),
    output: agentMethods['agent.executions.cancel'].result
  }),
  'remote_desktop.interactions_list': defineRoute({
    input: host.extend({ params: agentMethods['agent.interactions.list'].params }),
    output: agentMethods['agent.interactions.list'].result
  }),
  'remote_desktop.interaction_get': defineRoute({
    input: host.extend({ params: agentMethods['agent.interactions.get'].params }),
    output: agentMethods['agent.interactions.get'].result
  }),
  'remote_desktop.interaction_respond': defineRoute({
    input: host.extend({ params: agentMethods['agent.interactions.respond'].params }),
    output: agentMethods['agent.interactions.respond'].result
  })
}
