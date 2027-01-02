import * as z from 'zod'

import { AbsoluteFilePathSchema } from '@shared/types/file'
import { isWorkspaceIconPath } from '@shared/utils/workspaceIcon'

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

const MAX_WORKSPACE_ICON_LENGTH = 512
const WORKSPACE_ICON_ID_SET: ReadonlySet<string> = new Set(WORKSPACE_ICON_IDS)

export type ParsedWorkspaceIcon =
  | { readonly kind: 'lucide'; readonly id: WorkspaceIconId }
  | { readonly kind: 'emoji'; readonly value: string }
  | { readonly kind: 'url'; readonly url: string }
  | { readonly kind: 'project'; readonly path: string }

const WINDOWS_RESERVED_DEVICE_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const WINDOWS_FORBIDDEN_FILENAME_CHAR_RE = /[<>:"|?*]/

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** Validates that a project display name can safely serve as a single leaf directory name across platforms. */
export function isValidWorkspaceFolderName(rawName: string): boolean {
  const trimmed = rawName.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') return false
  if (trimmed.includes('/') || trimmed.includes('\\') || hasControlChar(trimmed)) return false
  if (WINDOWS_FORBIDDEN_FILENAME_CHAR_RE.test(trimmed) || trimmed.endsWith('.')) return false
  return !WINDOWS_RESERVED_DEVICE_NAME_RE.test(trimmed)
}

export function parseWorkspaceIcon(value: string | null | undefined): ParsedWorkspaceIcon | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_WORKSPACE_ICON_LENGTH) return null
  if (trimmed.startsWith('project:')) {
    const path = trimmed.slice('project:'.length)
    return isWorkspaceIconPath(path) ? { kind: 'project', path } : null
  }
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
  .max(MAX_WORKSPACE_ICON_LENGTH)
  .refine((v) => parseWorkspaceIcon(v) !== null, { message: 'Invalid workspace icon' })

export const AgentWorkspaceNameSchema = z.string().trim().min(1)
export const RegisterAgentWorkspaceSchema = z.strictObject({
  path: z.string().trim().pipe(AbsoluteFilePathSchema),
  name: AgentWorkspaceNameSchema.optional(),
  icon: AgentWorkspaceIconSchema.nullable().optional()
})
export const CreateEmptyAgentWorkspaceSchema = z.strictObject({
  parentDir: z.string().trim().pipe(AbsoluteFilePathSchema),
  name: AgentWorkspaceNameSchema.refine(isValidWorkspaceFolderName, {
    message: 'Project name must be a valid folder name'
  }),
  icon: AgentWorkspaceIconSchema.nullable().optional(),
  initGit: z.boolean().optional()
})
export type CreateEmptyAgentWorkspaceDto = z.infer<typeof CreateEmptyAgentWorkspaceSchema>
export const AgentWorkspaceCreateDefaultsSchema = z.strictObject({
  defaultProjectsDir: AbsoluteFilePathSchema,
  gitAvailable: z.boolean()
})
export type AgentWorkspaceCreateDefaults = z.infer<typeof AgentWorkspaceCreateDefaultsSchema>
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

// Public workspace and session records identify a pin without disclosing its relative path.
export const PROJECT_ICON_MARKER = 'project'

export function workspaceIconForDisplay(icon: string | null) {
  return icon?.trimStart().startsWith('project:') ? PROJECT_ICON_MARKER : icon
}

const DisplayIconSchema = z
  .literal(PROJECT_ICON_MARKER)
  .or(AgentWorkspaceIconSchema.refine((icon) => workspaceIconForDisplay(icon) === icon))

export const AgentWorkspaceEntitySchema = z.strictObject({
  id: z.string(),
  name: AgentWorkspaceNameSchema,
  path: AgentWorkspacePathSchema,
  icon: DisplayIconSchema.nullable().optional(),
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
