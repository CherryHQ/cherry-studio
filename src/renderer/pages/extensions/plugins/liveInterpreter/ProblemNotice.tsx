import { TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { ERROR_KEYS } from '@renderer/components/interpretation/captionErrors'

import { problemKey } from './problemText'
import type { InterpreterSession, InterpreterSetup } from './useInterpreterSetup'

interface Props {
  readonly setup: InterpreterSetup
  readonly session: InterpreterSession
}

/** Why the last command was refused, or why a session cannot start. Nothing when all is well. */
export function ProblemNotice({ setup: { problem }, session: { active, refusal } }: Props) {
  const { t } = useTranslation()
  const error = refusal ? ERROR_KEYS[refusal] : !active && problem ? problemKey(problem) : undefined
  return (
    error && (
      <p role="alert" className="flex min-w-0 items-center gap-2 text-sm">
        <TriangleAlert aria-hidden className="size-4 shrink-0 text-warning" />
        {t(error)}
      </p>
    )
  )
}
