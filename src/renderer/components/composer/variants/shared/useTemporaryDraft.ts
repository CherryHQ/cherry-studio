import { type SetStateAction, useCallback, useRef, useState } from 'react'

import type { ComposerSerializedDraft } from '../../tokens'

export function useTemporaryDraft(initial: ComposerSerializedDraft | null = null) {
  const [temporaryDraft, setDraft] = useState(initial)
  const revision = useRef(0)
  const setTemporaryDraft = useCallback((next: SetStateAction<ComposerSerializedDraft | null>) => {
    revision.current++
    setDraft(next)
  }, [])

  /** Returns a check that the temporary draft is still the submitted one once the send was accepted. */
  const beginTemporarySubmission = useCallback(() => {
    const submitted = revision.current
    return () => revision.current === submitted
  }, [])

  return { temporaryDraft, setTemporaryDraft, beginTemporarySubmission }
}
