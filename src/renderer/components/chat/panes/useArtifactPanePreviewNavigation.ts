import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { ipcApi } from '@renderer/ipc'
import type { InputFilePreview } from '@renderer/types/inputFilePreview'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { createFilePathHandle } from '@shared/utils/file'

import type { ArtifactPaneFileSelection } from './artifactPanePath'
import { getArtifactPaneSelectionPath, resolveArtifactPaneFileSelection } from './artifactPanePath'
import { useRightPanelActions, useRightPanelState } from './Shell'

interface PreviewReturnTarget {
  closePane: boolean
  panelId?: string
  previous?: PreviewReturnTarget
  selection: ArtifactPaneFileSelection | null
  /** The attachment preview that recorded this target; only closing it returns here. */
  owner?: ArtifactPaneFileSelection
}

interface SelectionGeneration {
  current: number
}

interface UseArtifactPanePreviewNavigationOptions {
  enabled?: boolean
  paneId: string
  previewFileSelection: ArtifactPaneFileSelection | null
  /** `closeActive` asks the host to drop the active file before showing `selection`. */
  requestFileSelection: (
    selection: ArtifactPaneFileSelection | null,
    onAccepted?: () => void,
    closeActive?: boolean
  ) => void
  /** Shared with other file navigations so a newer artifact or attachment wins. */
  selectionGenerationRef?: SelectionGeneration
  scopeKey?: string
  /** Committed workspace. Return history clears only when this or `scopeKey` changes. */
  acceptedWorkspacePath?: string
  /** Incoming workspace. Changes invalidate in-flight metadata and do not clear return history. */
  workspacePath?: string
}

function isSameAcceptedSelection(current: ArtifactPaneFileSelection | null, next: ArtifactPaneFileSelection): boolean {
  if (!current) return false
  return (
    current.workspacePath === next.workspacePath &&
    current.filePath === next.filePath &&
    (current.previewType ?? 'artifact') === (next.previewType ?? 'artifact') &&
    Boolean(current.readOnly) === Boolean(next.readOnly)
  )
}

function createInputFileSelection(
  input: InputFilePreview,
  workspacePath: string | undefined,
  previewPath: InputFilePreview['previewPath']
): ArtifactPaneFileSelection | null {
  const selection = resolveArtifactPaneFileSelection(workspacePath, previewPath)
  if (!selection) return null

  return {
    ...selection,
    displayName: input.displayName,
    displayPath: input.originalPath ?? previewPath,
    previewType: 'file',
    readOnly: true
  }
}

interface PreviewNavigationDeps {
  readonly enabled: boolean
  readonly paneId: string
  readonly panelActions: ReturnType<typeof useRightPanelActions>
  readonly panelState: ReturnType<typeof useRightPanelState>
  readonly previewFileSelection: ArtifactPaneFileSelection | null
  readonly requestFileSelection: UseArtifactPanePreviewNavigationOptions['requestFileSelection']
  readonly requestRef: SelectionGeneration
  readonly returnRef: { current: PreviewReturnTarget | null }
  readonly workspacePath: string | undefined
}

function createPreviewNavigationActions(depsRef: { readonly current: PreviewNavigationDeps }) {
  const beginRequest = () => {
    const { requestRef } = depsRef.current
    requestRef.current += 1
    return requestRef.current
  }

  const isCurrentRequest = (requestId: number) => depsRef.current.requestRef.current === requestId

  const rememberPreviewReturnTarget = () => {
    const { paneId, panelState, previewFileSelection, returnRef } = depsRef.current
    if (!returnRef.current || !panelState.presentationOpen || panelState.activePanelId !== paneId) {
      returnRef.current = {
        closePane: !panelState.presentationOpen,
        panelId: panelState.presentationOpen ? panelState.activePanelId : undefined,
        selection: previewFileSelection
      }
    }
  }

  const validateSelection = async (selection: ArtifactPaneFileSelection, requestId: number, onCommit?: () => void) => {
    let nextSelection: ArtifactPaneFileSelection | null = selection
    try {
      const metadata = await ipcApi.request(
        'file.get_metadata',
        createFilePathHandle(getArtifactPaneSelectionPath(selection))
      )
      if (metadata?.kind === 'directory') nextSelection = null
    } catch {
      // Keep inaccessible files selected so the preview can report the error.
    }
    if (!isCurrentRequest(requestId) || !nextSelection) return
    depsRef.current.requestFileSelection(nextSelection, () => {
      onCommit?.()
      depsRef.current.panelActions.requestOpen(depsRef.current.paneId, { userInitiated: true })
    })
  }

  const captureInputPreviewReturnTarget = () => {
    const { paneId, previewFileSelection, returnRef } = depsRef.current
    if (!previewFileSelection || (previewFileSelection.previewType !== 'file' && !returnRef.current)) return
    returnRef.current = {
      closePane: false,
      panelId: paneId,
      previous: returnRef.current ?? undefined,
      selection: previewFileSelection
    }
  }

  const previewInputFile = (input: InputFilePreview) => {
    const { enabled, workspacePath } = depsRef.current
    if (!enabled) return
    if (!createInputFileSelection(input, workspacePath, input.previewPath)) return

    const requestId = beginRequest()
    void (async () => {
      let previewPath = input.previewPath

      if (input.originalPath && input.originalPath !== input.previewPath) {
        try {
          const originalMetadata = await ipcApi.request('file.get_metadata', createFilePathHandle(input.originalPath))
          if (!isCurrentRequest(requestId)) return
          if (originalMetadata?.kind === 'file') {
            await ipcApi.request('file.read', {
              handle: createFilePathHandle(input.originalPath),
              options: { mode: 'range', offset: 0, length: 1 }
            })
            if (!isCurrentRequest(requestId)) return
            previewPath = input.originalPath
          }
        } catch {
          if (!isCurrentRequest(requestId)) return
        }
      }

      if (previewPath === input.previewPath && input.fileEntryId) {
        try {
          const managedPath = await ipcApi.request('file.get_physical_path', { id: input.fileEntryId })
          if (!isCurrentRequest(requestId)) return
          previewPath = AbsoluteFilePathSchema.safeParse(managedPath).data ?? input.previewPath
        } catch {
          if (!isCurrentRequest(requestId)) return
        }
      }

      if (!isCurrentRequest(requestId)) return
      const selection =
        createInputFileSelection(input, workspacePath, previewPath) ??
        (previewPath === input.previewPath ? null : createInputFileSelection(input, workspacePath, input.previewPath))
      if (!selection) return
      await validateSelection(selection, requestId, () => {
        const { previewFileSelection, returnRef } = depsRef.current
        const before = returnRef.current
        if (!isSameAcceptedSelection(previewFileSelection, selection)) captureInputPreviewReturnTarget()
        rememberPreviewReturnTarget()
        if (returnRef.current && returnRef.current !== before) returnRef.current.owner = selection
      })
    })()
  }

  const closeFilePreview = () => {
    beginRequest()
    const { panelActions, previewFileSelection, requestFileSelection, returnRef } = depsRef.current
    const returnTarget = returnRef.current
    // Closing any other file, e.g. one opened from a link in the attachment, just closes its tab.
    if (returnTarget?.owner && !isSameAcceptedSelection(previewFileSelection, returnTarget.owner)) {
      requestFileSelection(null, undefined, true)
      return
    }
    requestFileSelection(
      returnTarget?.selection ?? null,
      () => {
        if (returnRef.current !== returnTarget) return
        returnRef.current = returnTarget?.previous ?? null
        if (!returnTarget) return
        if (returnTarget.closePane) {
          panelActions.close()
          return
        }
        if (returnTarget.panelId) panelActions.requestOpen(returnTarget.panelId)
      },
      true
    )
  }

  const invalidatePreviewRequests = () => {
    depsRef.current.requestRef.current += 1
  }

  const clearReturnTarget = () => {
    depsRef.current.returnRef.current = null
  }

  return {
    captureInputPreviewReturnTarget,
    clearReturnTarget,
    closeFilePreview,
    invalidatePreviewRequests,
    previewInputFile
  }
}

export function useArtifactPanePreviewNavigation({
  enabled = true,
  paneId,
  previewFileSelection,
  requestFileSelection,
  acceptedWorkspacePath,
  selectionGenerationRef,
  scopeKey,
  workspacePath
}: UseArtifactPanePreviewNavigationOptions) {
  const panelActions = useRightPanelActions()
  const panelState = useRightPanelState()
  const localRequestRef = useRef(0)
  const requestRef = selectionGenerationRef ?? localRequestRef
  const returnRef = useRef<PreviewReturnTarget | null>(null)

  useEffect(() => {
    return () => {
      requestRef.current += 1
    }
  }, [requestRef, scopeKey, workspacePath])

  useEffect(() => {
    return () => {
      returnRef.current = null
    }
  }, [acceptedWorkspacePath, scopeKey])

  const [depsRef] = useState<{ current: PreviewNavigationDeps }>(() => ({
    current: {
      enabled,
      paneId,
      panelActions,
      panelState,
      previewFileSelection,
      requestFileSelection,
      requestRef,
      returnRef,
      workspacePath
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      enabled,
      paneId,
      panelActions,
      panelState,
      previewFileSelection,
      requestFileSelection,
      requestRef,
      returnRef,
      workspacePath
    }
  }, [
    depsRef,
    enabled,
    paneId,
    panelActions,
    panelState,
    previewFileSelection,
    requestFileSelection,
    requestRef,
    workspacePath
  ])
  const [actions] = useState(() => createPreviewNavigationActions(depsRef))

  return actions
}
