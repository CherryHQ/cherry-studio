export const agentSessionDeleteFailureReasons = [
  'native_input_binding',
  'delivery_in_flight',
  'conversation_root'
] as const

export type AgentSessionDeleteFailureReason = (typeof agentSessionDeleteFailureReasons)[number]
