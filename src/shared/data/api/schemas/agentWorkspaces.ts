import * as z from 'zod'

import { AbsoluteFilePathSchema } from '@shared/types/file'

import type { OrderEndpoints } from './_endpointHelpers'

export const WORKSPACE_ICON_IDS = [
  'folder',
  'code',
  'terminal',
  'globe',
  'database',
  'cpu',
  'rocket',
  'book-open',
  'briefcase',
  'layers',
  'package',
  'sparkles',
  'bot',
  'file-text',
  'palette',
  'flask-conical',
  'shield',
  'server',
  'smartphone',
  'gamepad-2',
  'music',
  'camera',
  'graduation-cap',
  'wrench',
  'cloud',
  'box',
  'compass',
  'flame'
] as const

export type WorkspaceIconId = (typeof WORKSPACE_ICON_IDS)[number]

const WORKSPACE_ICON_ID_SET: ReadonlySet<string> = new Set(WORKSPACE_ICON_IDS)

export type ParsedWorkspaceIcon =
  | { readonly kind: 'lucide'; readonly id: WorkspaceIconId }
  | { readonly kind: 'emoji'; readonly value: string }
  | { readonly kind: 'url'; readonly url: string }

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function parseWorkspaceIcon(value: string | null | undefined): ParsedWorkspaceIcon | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('lucide:')) {
    const id = trimmed.slice('lucide:'.length)
    return WORKSPACE_ICON_ID_SET.has(id) ? { kind: 'lucide', id: id as WorkspaceIconId } : null
  }
  if (trimmed.startsWith('emoji:')) {
    const emoji = trimmed.slice('emoji:'.length).trim()
    if (emoji.length >= 1 && emoji.length <= 16 && !hasControlChar(emoji)) {
      return { kind: 'emoji', value: emoji }
    }
    return null
  }
  if (trimmed.startsWith('url:')) {
    const rawUrl = trimmed.slice('url:'.length).trim()
    if (!rawUrl || rawUrl.length > 500 || /\s/.test(rawUrl) || hasControlChar(rawUrl)) {
      return null
    }
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) {
        return null
      }
      return { kind: 'url', url: parsed.toString() }
    } catch {
      return null
    }
  }
  return null
}

export const AgentWorkspaceIconSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((v) => parseWorkspaceIcon(v) !== null, { message: 'Invalid workspace icon' })

export const AgentWorkspaceNameSchema = z.string().trim().min(1)
export const RegisterAgentWorkspaceSchema = z.strictObject({
  path: z.string().trim().pipe(AbsoluteFilePathSchema),
  name: AgentWorkspaceNameSchema.optional(),
  icon: AgentWorkspaceIconSchema.nullable().optional()
})
export const AgentWorkspacePathSchema = z.string().min(1)
export const AGENT_WORKSPACE_TYPES = ['user', 'system'] as const
export type AgentWorkspaceType = (typeof AGENT_WORKSPACE_TYPES)[number]
export const AGENT_WORKSPACE_TYPE = {
  USER: 'user',
  SYSTEM: 'system'
} as const satisfies Record<string, AgentWorkspaceType>
export const AgentWorkspaceTypeSchema = z.enum(AGENT_WORKSPACE_TYPES)

export const AgentSessionWorkspaceSourceSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('user'),
    workspaceId: z.string().min(1)
  }),
  z.strictObject({
    type: z.literal('system')
  })
])
export type AgentSessionWorkspaceSource = z.infer<typeof AgentSessionWorkspaceSourceSchema>

export const AgentWorkspaceEntitySchema = z.strictObject({
  id: z.string(),
  name: AgentWorkspaceNameSchema,
  path: AgentWorkspacePathSchema,
  icon: AgentWorkspaceIconSchema.nullable().optional(),
  type: AgentWorkspaceTypeSchema,
  orderKey: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
})
export type AgentWorkspaceEntity = z.infer<typeof AgentWorkspaceEntitySchema>

export const UpdateAgentWorkspaceSchema = z
  .strictObject({
    name: AgentWorkspaceNameSchema.optional(),
    icon: AgentWorkspaceIconSchema.nullable().optional()
  })
  .refine((data) => data.name !== undefined || data.icon !== undefined, {
    message: 'At least one workspace field must be provided'
  })
export type UpdateAgentWorkspaceDto = z.infer<typeof UpdateAgentWorkspaceSchema>

export interface AgentWorkspaceReferenceItem {
  id: string
  name: string
}

export interface AgentWorkspaceReferenceList {
  items: AgentWorkspaceReferenceItem[]
  total: number
}

export interface AgentWorkspaceReferences {
  sessions: AgentWorkspaceReferenceList
  channels: AgentWorkspaceReferenceList
  tasks: AgentWorkspaceReferenceList
}

export type AgentWorkspaceSchemas = {
  '/agent-workspaces': {
    GET: {
      response: AgentWorkspaceEntity[]
    }
  }

  '/agent-workspaces/:workspaceId': {
    GET: {
      params: { workspaceId: string }
      response: AgentWorkspaceEntity
    }
    PATCH: {
      params: { workspaceId: string }
      body: UpdateAgentWorkspaceDto
      response: AgentWorkspaceEntity
    }
  }

  /** List sessions and resource configurations that reference a user workspace. */
  '/agent-workspaces/:workspaceId/references': {
    GET: {
      params: { workspaceId: string }
      response: AgentWorkspaceReferences
    }
  }
} & OrderEndpoints<'/agent-workspaces'>
