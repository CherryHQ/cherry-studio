import { ChevronDown, ChevronRight, Pause, Play, ShieldCheck } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

type DemoStep = 0 | 1 | 2 | 3

const STEP_TITLE_KEYS: Record<DemoStep, string> = {
  0: 'settings.redaction.demo.step_1_title',
  1: 'settings.redaction.demo.step_2_title',
  2: 'settings.redaction.demo.step_3_title',
  3: 'settings.redaction.demo.step_4_title'
}

const STEP_DESC_KEYS: Record<DemoStep, string> = {
  0: 'settings.redaction.demo.step_1_desc',
  1: 'settings.redaction.demo.step_2_desc',
  2: 'settings.redaction.demo.step_3_desc',
  3: 'settings.redaction.demo.step_4_desc'
}

const STEP_SNIPPETS: Record<DemoStep, string> = {
  0: 'Help alice@example.com debug key sk-proj-9a8b7c6d5e4f',
  1: 'Help [CS_EMAIL_1] debug key [CS_API_KEY_1]',
  2: 'Checked [CS_EMAIL_1]. Rotate [CS_API_KEY_1] in .env.',
  3: 'Checked alice@example.com. Rotate sk-proj-9a8b7c6d5e4f in .env.'
}

const STEP_INDICES: readonly DemoStep[] = [0, 1, 2, 3]

export function MechanismDemoCard() {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const [step, setStep] = useState<DemoStep>(0)
  const [playing, setPlaying] = useState(false)

  useEffect(() => {
    if (!expanded || !playing) return
    const timer = window.setInterval(() => {
      setStep((prev) => ((prev + 1) % 4) as DemoStep)
    }, 1800)
    return () => window.clearInterval(timer)
  }, [expanded, playing])

  const handleToggleExpand = () => {
    setExpanded((prev) => {
      if (prev) setPlaying(false)
      return !prev
    })
  }

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={handleToggleExpand}
        className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/40">
        <div className="flex items-center gap-3">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <ShieldCheck className="size-4" />
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="text-sm font-medium">{t('settings.redaction.demo.title')}</span>
            <span className="text-xs text-muted-foreground">{t('settings.redaction.demo.subtitle')}</span>
          </div>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="tabular-nums">0:27</span>
          {expanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        </div>
      </button>

      {expanded && (
        <div className="flex flex-col gap-3 border-t border-border/70 px-4 py-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {STEP_INDICES.map((index) => (
                <button
                  key={index}
                  type="button"
                  onClick={() => {
                    setPlaying(false)
                    setStep(index)
                  }}
                  className={cn(
                    'cursor-pointer rounded-full border px-2.5 py-1 text-xs transition-colors',
                    step === index
                      ? 'border-primary bg-primary/10 font-medium text-primary'
                      : 'border-border text-muted-foreground hover:text-foreground'
                  )}>
                  {index + 1}. {t(STEP_TITLE_KEYS[index])}
                </button>
              ))}
            </div>

            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setPlaying((prev) => !prev)}>
              {playing ? <Pause className="mr-1 size-3" /> : <Play className="mr-1 size-3" />}
              {playing ? t('settings.redaction.demo.pause') : t('settings.redaction.demo.play')}
            </Button>
          </div>

          <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/30 p-3">
            <div className="flex items-center gap-2">
              <Badge variant={step === 1 || step === 2 ? 'default' : 'secondary'}>{t(STEP_TITLE_KEYS[step])}</Badge>
              <span className="text-xs text-muted-foreground">{t(STEP_DESC_KEYS[step])}</span>
            </div>
            <pre className="overflow-x-auto font-mono text-xs text-foreground">{STEP_SNIPPETS[step]}</pre>
          </div>
        </div>
      )}
    </div>
  )
}
