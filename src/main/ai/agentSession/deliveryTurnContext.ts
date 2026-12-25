import type { AgentSessionDelivery } from '@shared/ai/agentSessionDelivery'

/**
 * Host-authored context materialized at runtime for inbound cross-Session task deliveries.
 *
 * The durable delivery row keeps sender content verbatim for transcript display and session
 * naming. Materializing this reminder inside `wrapAgentSessionDeliveryContent` from host-owned
 * delivery metadata tells the receiving Agent the reply contract and one-hop delegation ceiling
 * without interpolating editable sender names into the trusted region.
 *
 * Returns `null` for non-task deliveries whose contracts differ: scheduled-task run reports
 * (which carry `SCHEDULED_RUN_REPORT_NOTICE`), MCP task/event self-wakeups, and completion replies.
 */
export function buildDeliveryTurnContextText(delivery: AgentSessionDelivery): string | null {
  if (delivery.scheduledRun || delivery.wakeupKind || delivery.inReplyTo != null) {
    return null
  }
  if (delivery.replyPolicy !== 'completion' && delivery.replyPolicy !== 'none') {
    return null
  }

  const isCompletion = delivery.replyPolicy === 'completion'
  if (delivery.coordinated) {
    if (!isCompletion || delivery.projectEvent) return null
    return [
      '<system-reminder>',
      'Write the result in your final answer. It returns automatically to the assigning coordinator.',
      'Do not search other sessions for the recipient or send the report through another session.',
      '</system-reminder>'
    ].join('\n')
  }

  // Editable sender snapshots stay out of this trusted reminder; host-issued IDs identify the sender.
  const replyContract = isCompletion
    ? "Reply policy: completion — the sender requested this turn's result, and your final assistant output is returned to the sender's Session automatically as the delivery result. Write your answer as this turn's normal output."
    : "Reply policy: none — nothing is returned to the sender's Session automatically."
  const delegationGuidance = isCompletion
    ? "Cross-Session delegation tools (session_send, session_create, agent_delegate) require an interactive user turn and are denied in delivery-triggered turns. Do not try them or other cross-Session channels to answer — put everything the sender needs in this turn's final output."
    : 'Cross-Session delegation tools (session_send, session_create, agent_delegate) require an interactive user turn and are denied in delivery-triggered turns; do not retry them inside this turn.'

  return [
    '<system-reminder>',
    `This turn was started by a cross-Session delivery, not by the human user. Sender: Agent (id ${delivery.sender.agentId}) / Session (sessionId ${delivery.sender.sessionId}).`,
    replyContract,
    delegationGuidance,
    '</system-reminder>'
  ].join('\n')
}
