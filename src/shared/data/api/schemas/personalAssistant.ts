import * as z from 'zod'

export type PersonalAssistantBinding = {
  agentId: string
  mainSessionId: string
}

export type WorkSelection = { workRef: string; expectedRevision: number }
export type WorkArtifact = { fileEntryId: string; name: string; mediaType: string; position?: number }
export type WorkCardData = {
  workRef: string
  revision: number
  title: string
  owner: string
  status: 'accepted' | 'running' | 'completed' | 'failed' | 'cancelled' | 'blocked'
  blocker?: 'unavailable' | 'needs_review' | 'execution_failed' | 'approval'
  artifacts: WorkArtifact[]
  createdAt: number
}

export interface AssistantEntry {
  id: string
  kind: 'input' | 'answer' | 'progress' | 'notice'
  text: string
  createdAt: number
  attachments: WorkArtifact[]
  workRef?: string
  revision?: number
  state?: 'processing' | 'retry'
}

export type AssistantConversation = {
  entries: AssistantEntry[]
  work: WorkCardData[]
}

export type AssistantDestination =
  | { kind: 'ordinary' }
  | { kind: 'unavailable' }
  | { kind: 'personal-assistant' }
  | { kind: 'work-card'; workRef: string }

export const LinkConversationSchema = z.strictObject({ linked: z.boolean() })

export type PersonalAssistantSchemas = {
  '/pa/scopes/ensure': {
    POST: { response: PersonalAssistantBinding }
  }
  '/pa/conversation': {
    GET: { response: AssistantConversation }
  }
  '/pa/works': {
    GET: { response: WorkCardData[] }
  }
  '/pa/works/:id': {
    GET: { params: { id: string }; response: WorkCardData }
  }
  '/pa/links': {
    GET: { response: Array<{ id: string; name: string }> }
  }
  '/pa/links/:sessionId': {
    PUT: { params: { sessionId: string }; body: z.infer<typeof LinkConversationSchema>; response: void }
  }
  '/pa/entry/:sessionId': {
    GET: { params: { sessionId: string }; response: AssistantDestination }
  }
}
