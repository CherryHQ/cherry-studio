import * as z from 'zod'

import { AgentWorkspaceIconSchema, parseWorkspaceIcon } from '@shared/data/api/schemas/agentWorkspaces'
import { iconFormat } from '@shared/utils/workspaceIcon'

export const WorkspaceIdForIconSchema = z.string().min(1).max(256)
export const WorkspaceIconQuerySchema = z.strictObject({
  workspaceId: WorkspaceIdForIconSchema,
  current: z.boolean().optional(),
  includeSource: z.boolean().optional()
})
export const WorkspaceIconSnapshotSchema = z.strictObject({
  workspaceId: WorkspaceIdForIconSchema,
  revision: z.number().int().nonnegative(),
  status: z.enum(['unavailable', 'fixed', 'queued', 'scanning', 'found', 'missing', 'ambiguous', 'incomplete']),
  /** A host-generated WebP, never a persisted workspace choice or arbitrary URL. */
  thumbnail: z.string().startsWith('data:image/webp;base64,').max(44_000).optional(),
  // Only accompanies an editor's source, so an older form cannot relabel a saved thumbnail.
  pinned: z.literal(true).optional(),
  source: z.string().optional()
})

export const WorkspaceIconPreviewSchema = WorkspaceIconSnapshotSchema.pick({
  status: true,
  thumbnail: true,
  source: true
})
export const WorkspaceFolderSelectionSchema = z.strictObject({ selectionId: z.uuid() })

export function workspaceBitmapPath(icon: string) {
  const choice = parseWorkspaceIcon(icon)
  return choice?.kind === 'project' && iconFormat(choice.path, 'bitmap') ? choice.path : undefined
}

export const WorkspaceBitmapIconSchema = AgentWorkspaceIconSchema.refine((icon) => !!workspaceBitmapPath(icon))

export type WorkspaceIconPreview = z.infer<typeof WorkspaceIconPreviewSchema>
export type WorkspaceIconQuery = z.infer<typeof WorkspaceIconQuerySchema>
export type WorkspaceIconSnapshot = z.infer<typeof WorkspaceIconSnapshotSchema>
