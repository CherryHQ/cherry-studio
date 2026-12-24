import * as z from 'zod'

export const ConversationListSortBySchema = z.enum(['lastActivityAt', 'createdAt', 'name', 'orderKey'])
export type ConversationListSortBy = z.infer<typeof ConversationListSortBySchema>

export const ConversationListSortLocaleSchema = z
  .string()
  .min(1)
  .max(100)
  .refine((locale) => {
    try {
      return Intl.getCanonicalLocales(locale).length === 1
    } catch {
      return false
    }
  }, 'Invalid locale')

export const ConversationListSortSchema = z.discriminatedUnion('by', [
  z.object({ by: z.literal('orderKey') }),
  z.object({
    by: z.enum(['lastActivityAt', 'createdAt', 'name']),
    direction: z.enum(['asc', 'desc'])
  })
])
export type ConversationListSort = z.infer<typeof ConversationListSortSchema>

export const AGENT_SESSION_SHOW_FIELDS = ['agentAvatar', 'time', 'project', 'model'] as const
export type AgentSessionShowField = (typeof AGENT_SESSION_SHOW_FIELDS)[number]

export const AgentSessionShowConfigSchema = z.object({
  agentAvatar: z.boolean(),
  time: z.boolean(),
  project: z.boolean(),
  model: z.boolean(),
  slots: z.record(z.string(), z.boolean()).optional()
})
export type AgentSessionShowConfig = z.infer<typeof AgentSessionShowConfigSchema>

export const DEFAULT_AGENT_SESSION_SHOW_CONFIG: AgentSessionShowConfig = {
  agentAvatar: true,
  time: false,
  project: false,
  model: false,
  slots: {}
}
