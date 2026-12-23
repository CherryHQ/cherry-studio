// Compile-only consumers of the production gates, checked by pnpm typecheck:node.
import type { McpRuntimeService } from '@main/ai/mcp/McpRuntimeService'
import type { McpServer } from '@shared/data/types/mcpServer'

import type * as chat from '../chatGate'
import type * as claude from '../claudeGate'
import type * as pi from '../piToolGate'

declare const approvals: ReturnType<typeof pi.createPiInteractionPorts>['approvals']
declare const call: Parameters<typeof approvals.authorize>[0]
declare const bound: ReturnType<typeof chat.bindExternalChatTool>
declare const hook: ReturnType<typeof claude.createClaudeGate>
declare const runtime: McpRuntimeService
declare const server: McpServer
declare const builtinChat: ReturnType<typeof chat.bindBuiltinChatTool>

const plan = async () => false
const options = { toolCallId: 'lookup', messages: [] }
const decision = approvals.authorize(call, plan, (ask) => ask())
void bound.execute({}, options, {})
export const guard = hook.guard

// @ts-expect-error The durable memo must preserve the answer type.
void approvals.authorize(call, plan, async () => ({ kind: 'granted' as const }))
// @ts-expect-error A missing decision cannot grant access.
export const missing: Awaited<typeof decision> = undefined
// @ts-expect-error Only the original tool can be approved.
call.tool = 'other'
// @ts-expect-error The adapter cannot replace the call arguments.
call.args = { substitute: true }
// @ts-expect-error The approval port cannot execute tools.
void approvals.execute
// @ts-expect-error The Claude adapter cannot access the gate's internal decision.
void hook.review
// @ts-expect-error The Claude gate cannot execute tools.
void hook.execute
// @ts-expect-error A bound Chat caller cannot select a different server.
void bound.execute({}, options, { serverId: 'other' })
// @ts-expect-error Transport options cannot override the approved input.
void bound.execute({}, options, { args: { substitute: true } })
// @ts-expect-error The pre-dispatch recheck belongs to the transport.
runtime.bindDispatch(server, 'lookup')
// @ts-expect-error Built-in Chat tools bind execution directly without exposing a raw check.
void builtinChat?.check
// @ts-expect-error Native authorization stays private inside the Claude gate.
void hook.authorizeNativeTool
