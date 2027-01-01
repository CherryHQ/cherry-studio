import { Download, LoaderCircle, RotateCw, TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { ERROR_KEYS, PROVIDER_REASONS } from '@renderer/components/interpretation/captionErrors'
import { formatFileSize } from '@renderer/utils/file'
import type { InterpretationModelChoice } from '@shared/ai/interpretation'

import { useProblemText } from './problemText'
import { ProviderSettingsButton } from './ProviderSettingsButton'
import { SystemSettingsButton } from './SystemSettingsButton'
import type { InterpreterSession, InterpreterSetup } from './useInterpreterSetup'
import { useModelInstallation } from './useModelInstallation'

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
  const problemText = useProblemText(setup.modelsOf(setup.engine?.id))
  if (!hasProblem(props)) return null

  const problem = session.active ? undefined : setup.problem
  // What stands in the way now matters more than what happened before.
  const reason = session.refusal ?? (problem ? undefined : session.failure)
  const installing = !reason && problem === 'model_installing'
  const engine = reason && !session.refusal ? session.failedEngine : setup.engine
  const providerId = engine?.kind === 'cloud' ? engine.providerId : undefined
  const isProviderProblem = [...PROVIDER_REASONS].some((known) => known === (reason ?? problem))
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
      {(problem === 'model_required' || problem === 'model_installing') && <ModelInstall models={setup.models} />}
      {reason === 'microphone_permission' && <SystemSettingsButton source="microphone" />}
      {reason === 'system_sound_permission' && <SystemSettingsButton source="system" />}
      {providerId && isProviderProblem && <ProviderSettingsButton providerId={providerId} />}
    </div>
  )
}

function ModelInstall({ models }: { readonly models: readonly InterpretationModelChoice[] }) {
  const { t } = useTranslation()
  const { missing, failed, downloading, bytes, freeBytes, install, cancel } = useModelInstallation(models)
  return (
    <>
      {missing && (
        <Button variant="outline" size="sm" onClick={() => void install()}>
          {failed ? <RotateCw aria-hidden className="size-3.5" /> : <Download aria-hidden className="size-3.5" />}
          {failed
            ? t('common.retry')
            : bytes
              ? t('interpretation.settings.install_size', { size: formatFileSize(bytes) })
              : t('interpretation.settings.install')}
        </Button>
      )}
      {downloading && (
        <Button variant="outline" size="sm" onClick={cancel}>
          {t('interpretation.settings.cancel_install')}
        </Button>
      )}
      {missing && freeBytes !== undefined && (
        <p role="alert" className="basis-full pl-6 text-xs">
          {t('interpretation.settings.disk_full', { needed: formatFileSize(bytes), free: formatFileSize(freeBytes) })}
        </p>
      )}
    </>
  )
}
