import { ArrowRight } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Checkbox, ControlRow } from '@cherrystudio/ui'
import { type ModelIconKey, modelIconRef, useIcon } from '@cherrystudio/ui/icons'
import AppLogo from '@renderer/assets/images/logo.png'

import { PrivacyPolicyLink } from '../privacy/PrivacyPolicyLink'

export const welcomeActionClass =
  'min-h-[clamp(3rem,4.95vw,4rem)] w-full justify-between rounded-xl px-5 py-3 text-left text-base font-semibold whitespace-normal xl:text-lg'

const orbits = [
  { diameter: 54, size: 8, start: -69, models: ['openai', 'gemini', 'deepseek'] },
  { diameter: 76, size: 7, start: -129, models: ['claude', 'qwen', 'mistral'] }
] as const

function OrbitLogo({ model, angle, size }: { model: ModelIconKey; angle: number; size: number }) {
  const Icon = useIcon(modelIconRef(model))
  if (!Icon) return null

  return (
    <div className="absolute inset-0" style={{ rotate: `${angle}deg` }}>
      <Icon
        variant="light"
        className="absolute top-1/2 left-full -translate-1/2 rounded-full"
        style={{ width: `${size}cqmin`, height: `${size}cqmin`, rotate: `${-angle}deg` }}
      />
    </div>
  )
}

export function WelcomeLayout({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const [before, after] = t('onboarding.welcome.title').split('Cherry Studio')

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3 md:flex-row md:overflow-hidden md:p-[1.25vw]">
      <div
        aria-hidden="true"
        className="relative grid h-[36vh] min-h-40 shrink-0 place-items-center overflow-hidden rounded-2xl bg-linear-156 from-violet-100/70 via-rose-50 to-pink-100/80 [container-type:size] md:h-full md:w-[52%] dark:from-violet-300/10 dark:via-rose-200/5 dark:to-pink-300/10">
        <div className="absolute inset-0 bg-radial from-rose-200/40 to-transparent to-70% dark:from-rose-300/10" />
        {/* Size the whole illustration against the shorter panel edge, including in stacked layouts. */}
        {orbits.map(({ diameter, size, start, models }) => (
          <div
            key={diameter}
            className="absolute aspect-square rounded-full border border-rose-900/15 opacity-55 dark:border-white/30 dark:opacity-30"
            style={{ width: `${diameter}cqmin` }}>
            {models.map((model, index) => (
              <OrbitLogo key={model} model={model} angle={start + index * 120} size={size} />
            ))}
          </div>
        ))}
        <img
          src={AppLogo}
          alt=""
          className="relative size-[min(22cqmin,9rem)] rounded-[27%] shadow-lg shadow-rose-900/10 dark:shadow-black/20"
        />
      </div>
      <div className="flex flex-1 flex-col items-center px-5 py-10 md:overflow-y-auto md:py-16">
        <div className="my-auto w-full max-w-[clamp(18rem,29.2vw,26rem)]">
          <h1 className="m-0 text-center text-[clamp(1.125rem,2.1vw,1.75rem)] font-medium text-muted-foreground md:text-left">
            {before}
            <strong className="block text-[clamp(2.25rem,4.25vw,3.75rem)] leading-tight font-bold tracking-tight text-foreground">
              Cherry Studio
            </strong>
            {after}
          </h1>

          {/* Reserve space for both login actions and their hint so the heading stays put. */}
          <div className="mt-8 min-h-[clamp(9rem,calc(10vw+3rem),11rem)] md:mt-[clamp(2rem,4vw,4rem)]">{children}</div>
        </div>
      </div>
    </div>
  )
}

interface WelcomeConsentProps {
  saving: boolean
  onContinue: (accepted: boolean) => void
}

export function WelcomeConsent({ saving, onContinue }: WelcomeConsentProps) {
  const { t } = useTranslation()
  const [checked, setChecked] = useState(true)

  return (
    <div className="flex flex-col gap-4">
      <ControlRow
        as="div"
        className="leading-relaxed text-muted-foreground"
        control={
          <Checkbox
            id="welcome-policy"
            size="sm"
            checked={checked}
            disabled={saving}
            className="border-muted-foreground/70 data-[state=checked]:bg-foreground data-[state=checked]:text-background"
            aria-labelledby="welcome-policy-label"
            onCheckedChange={(value) => setChecked(value === true)}
          />
        }>
        <div id="welcome-policy-label" className="text-pretty">
          <label htmlFor="welcome-policy" className="cursor-pointer">
            {t('onboarding.privacy.notice')}
          </label>
          <PrivacyPolicyLink className="ml-1 h-auto min-h-0 p-0 align-baseline text-[length:inherit] text-foreground underline decoration-muted-foreground/60 underline-offset-4">
            {t('onboarding.privacy.policy')}
          </PrivacyPolicyLink>
          {t('onboarding.privacy.period')}
        </div>
      </ControlRow>
      <Button
        size="lg"
        disabled={saving}
        loading={saving}
        className={welcomeActionClass}
        onClick={() => onContinue(checked)}>
        {t('onboarding.provider_setup.next')}
        <ArrowRight aria-hidden="true" className="size-5" />
      </Button>
    </div>
  )
}
