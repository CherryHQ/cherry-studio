import type { RefObject } from 'react'

import { CommandFocusScope } from '@renderer/components/command'
import { useCommandHandler } from '@renderer/hooks/command'
import { useIsActiveTab } from '@renderer/hooks/tab'

import type { ComposerSurfaceProps } from './ComposerSurfaceRuntime'

interface ComposerFocusShortcutProps {
  focus: () => void
  editable?: boolean
  inputRef: RefObject<HTMLElement | null>
  draft: Pick<ComposerSurfaceProps, 'text' | 'tokens' | 'filesCount' | 'draftTokens' | 'editingState'>
}

export function ComposerFocusShortcut({ focus, editable = true, inputRef, draft }: ComposerFocusShortcutProps) {
  const isActiveTab = useIsActiveTab()
  useCommandHandler('chat.input.focus', focus, { enabled: isActiveTab && editable })

  const empty =
    !draft.text && !draft.tokens.length && !draft.draftTokens?.length && !draft.filesCount && !draft.editingState
  return (
    <CommandFocusScope rootRef={inputRef} context={{ 'composer.empty': isActiveTab && editable && empty }}>
      {null}
    </CommandFocusScope>
  )
}
