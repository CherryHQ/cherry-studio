import { useId, useState } from 'react'

import { usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import type { AgentWorkspaceProvisionerOptionsProps } from '@cherrystudio/plugin-sdk/ui/agent'
import { Button, Input, Label } from '@cherrystudio/ui'

/** Optional branch and base ref for a new worktree; empty fields let the server pick defaults. */
export function WorktreeOptionsForm({ onSubmit, onCancel }: AgentWorkspaceProvisionerOptionsProps) {
  const { t } = usePluginTranslation()
  const branchId = useId()
  const baseRefId = useId()
  const [branch, setBranch] = useState('')
  const [baseRef, setBaseRef] = useState('')

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit({ branch: branch.trim() || undefined, baseRef: baseRef.trim() || undefined })
      }}>
      <div className="space-y-1.5">
        <Label htmlFor={branchId}>{t('worktree.options.branch')}</Label>
        <Input
          id={branchId}
          value={branch}
          placeholder={t('worktree.options.branch_placeholder')}
          onChange={(event) => setBranch(event.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={baseRefId}>{t('worktree.options.base_ref')}</Label>
        <Input
          id={baseRefId}
          value={baseRef}
          placeholder={t('worktree.options.base_ref_placeholder')}
          onChange={(event) => setBaseRef(event.target.value)}
        />
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel}>
          {t('worktree.options.cancel')}
        </Button>
        <Button type="submit">{t('worktree.options.create')}</Button>
      </div>
    </form>
  )
}
