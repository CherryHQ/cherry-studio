export type PersonalAssistantBinding = {
  agentId: string
  mainSessionId: string
}

export type PersonalAssistantSchemas = {
  '/pa/scopes/ensure': {
    POST: { response: PersonalAssistantBinding }
  }
}
