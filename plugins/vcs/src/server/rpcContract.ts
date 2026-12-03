import * as z from 'zod'

import { oc } from '@cherrystudio/plugin-sdk/server'

export const GitRefItemSchema = z.object({
  ref: z.string(),
  name: z.string(),
  kind: z.enum(['local', 'remote']),
  isCurrent: z.boolean(),
  isDefault: z.boolean(),
  isWorktree: z.boolean()
})
export type GitRefItem = z.infer<typeof GitRefItemSchema>

export const vcsRpcContract = {
  worktree: {
    listRefs: oc
      .input(
        z.object({
          parentPath: z.string().min(1),
          query: z.string().optional(),
          limit: z.number().int().min(1).max(5000).optional()
        })
      )
      .output(
        z.object({
          items: z.array(GitRefItemSchema),
          totalCount: z.number().int().nonnegative(),
          currentBranch: z.string().nullable()
        })
      ),
    getCurrentBranch: oc
      .input(z.object({ workspacePath: z.string().min(1) }))
      .output(z.object({ branch: z.string().nullable() }))
  },
  branch: {
    inspectSwitch: oc
      .input(
        z.object({
          workspacePath: z.string().min(1),
          targetRef: z.string().min(1),
          targetKind: z.enum(['local', 'remote'])
        })
      )
      .output(
        z.object({
          dirtyCount: z.number().int().nonnegative(),
          checkedOutInWorktree: z.boolean(),
          targetBranchName: z.string()
        })
      ),
    switch: oc
      .input(
        z.object({
          workspacePath: z.string().min(1),
          targetRef: z.string().min(1),
          targetKind: z.enum(['local', 'remote']),
          strategy: z.enum(['normal', 'stash'])
        })
      )
      .output(
        z.object({
          branch: z.string().nullable(),
          stashed: z.boolean()
        })
      )
  }
}

export type VcsRpcContract = typeof vcsRpcContract
