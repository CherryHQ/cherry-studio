import type { RefObject } from 'react'

import { CommandFocusScope } from '@renderer/components/command'
import { useCommandHandler } from '@renderer/hooks/command'
import { useIsActiveTab } from '@renderer/hooks/tab'

import type { ComposerSurfaceProps } from './ComposerSurfaceRuntime'

interface ComposerFocusShortcutProps {
  focus: () => void
  editable?: boolean
  inputRef: RefObject<HTMLElement | null>
  draft: Pick<
    ComposerSurfaceProps,
    'text' | 'tokens' | 'filesCount' | 'draftTokens' | 'editingState' | 'editingFollowup'
  >
  editorEmpty?: boolean
}

export function ComposerFocusShortcut({
  focus,
  editable = true,
  inputRef,
  draft,
  editorEmpty
}: ComposerFocusShortcutProps) {
  const isActiveTab = useIsActiveTab()
  useCommandHandler('chat.input.focus', focus, { enabled: isActiveTab && editable })

  // Restored tokens seed the editor, but can outlive the content the user has since cleared.
  const empty =
    (editorEmpty ?? !draft.draftTokens?.length) &&
    !draft.text &&
    !draft.tokens.length &&
    !draft.filesCount &&
    !draft.editingState &&
    !draft.editingFollowup
  return (
    <CommandFocusScope rootRef={inputRef} context={{ 'composer.empty': isActiveTab && editable && empty }}>
      {null}
    </CommandFocusScope>
  )
}
