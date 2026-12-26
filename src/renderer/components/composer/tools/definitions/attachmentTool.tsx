import { AttachmentToolRuntime } from '@renderer/components/composer/tools/components/AttachmentButton'
import { ATTACHMENT_TOOLBAR_MANIFEST } from '@renderer/components/composer/tools/toolbarManifests'
import { defineTool } from '@renderer/components/composer/tools/types'

import { filesForDraft } from '../../variants/shared/composerTokens'

const attachmentTool = defineTool({
  key: 'attachment',
  label: ATTACHMENT_TOOLBAR_MANIFEST.label,

  visibleInScopes: ATTACHMENT_TOOLBAR_MANIFEST.visibleInScopes,

  dependencies: {
    state: ['files', 'couldAddImageFile', 'extensions'] as const,
    actions: ['setFiles'] as const
  },

  composer: {
    runtime: ({ context }) => {
      const { state, actions, launcher } = context

      return (
        <AttachmentToolRuntime
          launcher={launcher}
          couldAddImageFile={state.couldAddImageFile}
          extensions={state.extensions}
          files={state.files}
          setFiles={actions.setFiles}
        />
      )
    },
    // Editor→state: keep only files still present as a file token, deduping by token id in one
    // pass (folds the variants' separate prune + dedup effect into the file-owning tool).
    tokens: {
      reconcile: (draftTokens, { actions }) => {
        actions.setFiles?.((prev) => filesForDraft(prev, draftTokens))
      }
    }
  }
})

// Register the tool

export default attachmentTool
