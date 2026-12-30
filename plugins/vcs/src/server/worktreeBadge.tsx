/** @jsxImportSource @cherrystudio/plugin-sdk/gen-ui */
import { genUi, ui } from '@cherrystudio/plugin-sdk/gen-ui'
import type { SurfaceScope, SurfaceSnapshot } from '@cherrystudio/plugin-sdk/server'

import { gitWorktreeId } from '../contract'

function compact(value: string, limit: number) {
  return value.length > limit ? value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : value
}

export function readGitSurface({ environment }: Pick<SurfaceScope, 'environment'>): SurfaceSnapshot {
  if (environment?.provisionerId !== gitWorktreeId || !environment.label.trim()) return { actions: [] }
  const label = compact(environment.label.trim(), 256)
  return {
    actions: [],
    badge: {
      label,
      tone: 'neutral',
      content: genUi(
        <ui.Stack id="worktree" direction="horizontal" align="center" gap="xs">
          <ui.Icon id="branch" name="code" symbol="git-branch" size="sm" />
          <ui.Text id="name" text={compact(label, 48)} variant="caption" />
        </ui.Stack>
      )
    }
  }
}
