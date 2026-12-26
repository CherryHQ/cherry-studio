import { useTranslation } from 'react-i18next'

import { cn } from '@renderer/utils/style'

export type DeviceOnboardingStep = 'download' | 'connect'

interface DeviceOnboardingStepperProps {
  activeStep: DeviceOnboardingStep
  onStepChange: (step: DeviceOnboardingStep) => void
  className?: string
}

export function DeviceOnboardingStepper({ activeStep, onStepChange, className }: DeviceOnboardingStepperProps) {
  const { t } = useTranslation()

  const steps: { id: DeviceOnboardingStep; number: number; label: string }[] = [
    { id: 'download', number: 1, label: t('deviceConnections.guide.stepDownload') },
    { id: 'connect', number: 2, label: t('deviceConnections.guide.stepPair') }
  ]

  return (
    <ol
      aria-label={t('deviceConnections.pairing.title')}
      className={cn('flex flex-wrap items-center gap-x-3 gap-y-2', className)}>
      {steps.map((item, index) => {
        const isActive = item.id === activeStep
        return (
          <li key={item.id} aria-current={isActive ? 'step' : undefined} className="flex min-w-0 items-center gap-3">
            {index > 0 && <span aria-hidden="true" className="hidden h-px w-8 shrink-0 bg-border @xs:block" />}
            {isActive ? (
              <div className="flex min-w-0 items-center gap-2.5 text-sm font-semibold text-foreground">
                <span
                  aria-hidden="true"
                  className="grid size-6 shrink-0 place-items-center rounded-full bg-neutral-600 text-xs font-semibold text-white dark:bg-neutral-200 dark:text-neutral-900">
                  {item.number}
                </span>
                <span className="min-w-0 wrap-break-word">{item.label}</span>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => onStepChange(item.id)}
                className="group flex min-w-0 text-start cursor-pointer items-center gap-2.5 text-sm font-normal text-muted-foreground transition-colors hover:text-foreground">
                <span
                  aria-hidden="true"
                  className="grid size-6 shrink-0 place-items-center rounded-full bg-neutral-200 text-xs font-semibold text-neutral-600 transition-colors group-hover:bg-neutral-300 dark:bg-muted dark:text-muted-foreground dark:group-hover:bg-accent">
                  {item.number}
                </span>
                <span className="min-w-0 wrap-break-word">{item.label}</span>
              </button>
            )}
          </li>
        )
      })}
    </ol>
  )
}
