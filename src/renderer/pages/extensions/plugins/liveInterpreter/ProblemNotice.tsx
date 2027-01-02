import { LoaderCircle, TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { ERROR_KEYS } from '@renderer/components/interpretation/captionErrors'

import { MicrophoneSettingsButton } from './MicrophoneSettingsButton'
import { ModelInstall } from './ModelInstall'
import { useProblemText } from './problemText'
import type { InterpreterSession, InterpreterSetup } from './useInterpreterSetup'

interface Props {
  readonly setup: InterpreterSetup
  readonly session: InterpreterSession
  /** Also tells why the last session broke off. */
  readonly withFailure?: boolean
}

/** Whether there is anything to tell. */
export function hasProblem({ setup: { problem }, session: { active, refusal, failure }, withFailure }: Props): boolean {
  return Boolean(refusal || (!active && (problem || (withFailure && failure))))
}

/** Why the last command was refused, or why a session cannot start, with the way out. Nothing when all is well. */
export function ProblemNotice(props: Props) {
  const { t } = useTranslation()
  const { setup, session } = props
  const problemText = useProblemText(setup.models)
  if (!hasProblem(props)) return null

  const problem = session.active ? undefined : setup.problem
  // What stands in the way now matters more than what happened before.
  const reason = session.refusal ?? (problem ? undefined : session.failure)
  const installing = !reason && problem === 'model_installing'
  const Icon = installing ? LoaderCircle : TriangleAlert
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
      <p role={installing ? 'status' : 'alert'} className="flex min-w-0 items-center gap-2 text-sm">
        <Icon
          aria-hidden
          className={
            installing
              ? 'size-4 shrink-0 text-muted-foreground motion-safe:animate-spin'
              : 'size-4 shrink-0 text-warning'
          }
        />
        {reason ? t(ERROR_KEYS[reason]) : problemText(problem!)}
      </p>
      {(problem === 'model_required' || problem === 'model_installing') && (
        <ModelInstall bundleIds={setup.models.filter(({ selected }) => selected).map(({ bundleId }) => bundleId)} />
      )}
      {reason === 'microphone_permission' && <MicrophoneSettingsButton />}
    </div>
  )
}
