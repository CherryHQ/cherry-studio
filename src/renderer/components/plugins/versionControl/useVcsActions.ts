import { useState } from 'react'

import type { VersionControlContract } from '@cherrystudio/plugin-sdk'
import type { VcsAction, VcsActionStatus } from '@cherrystudio/protocol/domain/version-control'
import {
  usePluginQuery,
  usePluginRpcClient,
  usePluginTranslation,
  useWindow
} from '@renderer/hooks/plugins/pluginScope'

import { vcsActionErrorMessage } from './vcsActionErrorMessage'
import { type ChangeEvent, workspaceChanges } from './vcsChangesEvents'

export function useVcsActions(workspacePath: string | null, changeEvent?: ChangeEvent) {
  const rpc = usePluginRpcClient<VersionControlContract>()
  const { t } = usePluginTranslation()
  const windowApi = useWindow()
  const { data, error: loadError } = usePluginQuery<VcsActionStatus>({
    key: 'version-control:status:' + workspacePath,
    enabled: !!workspacePath,
    staleTimeMs: 0,
    fetcher: ({ signal }) => rpc.changes.status({ workspacePath: workspacePath! }, { signal }),
    events: workspaceChanges(changeEvent, workspacePath)
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [draft, setDraft] = useState<{ text: string; status: VcsActionStatus }>()
  const status = loadError ? undefined : data
  const notify = (input: Parameters<NonNullable<typeof windowApi>['notify']>[0]) => {
    try {
      windowApi?.notify(input)
    } catch {
      // A completed write can outlive its window.
    }
  }

  async function run(action: VcsAction, paths?: string[]) {
    if (!workspacePath || !status || action.disabled || busy) return false
    const requiresMessage = action.kind === 'message'
    const message = draft?.text.trim()
    if (requiresMessage && !message) {
      setError(t('changes.commit.empty_message'))
      return false
    }
    if (paths?.length === 0) {
      setError(t('changes.commit.no_files'))
      return false
    }
    setBusy(true)
    setError(undefined)
    try {
      const result = await rpc.changes.execute({
        workspacePath,
        actionId: action.id,
        target: requiresMessage && draft ? draft.status.target : status.target,
        ...(requiresMessage && { message, ...(paths && { paths }) })
      })
      if (requiresMessage) setDraft(undefined)
      if (result.kind === 'partial') {
        const title = vcsActionErrorMessage(result, t)
        setError(title)
        notify({ level: 'error', title })
      } else {
        notify({ level: 'success', title: t(result.labelKey, result.values) })
      }
      return true
    } catch (err) {
      const description = vcsActionErrorMessage(err, t)
      setError(description)
      if (!requiresMessage) notify({ level: 'error', title: t('changes.toast.action_failed'), description })
      return false
    } finally {
      setBusy(false)
    }
  }

  return {
    status,
    busy,
    error,
    run,
    message: draft?.text ?? '',
    draftStatus: draft?.status,
    setMessage: (text: string) => {
      if (status) setDraft((prev) => ({ text, status: prev?.status ?? status }))
    },
    reset: () => {
      setDraft(undefined)
      setError(undefined)
    }
  }
}
