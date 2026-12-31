import { ALargeSmall, Captions, Cloud, Languages, Laptop, type LucideIcon, Pause, Play, Square } from 'lucide-react'
import { type ComponentProps, type FC, type KeyboardEvent, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger
} from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'
import type { InterpretationDirection, InterpretationSessionState } from '@shared/ai/interpretation'
import type { InterpretationCaptionContent } from '@shared/data/preference/preferenceTypes'

import { CaptionMessageIcon, type CaptionMessage } from './CaptionNoticeBar'
import type { CaptionSession } from './captionSession'
import { CaptionStylePanel } from './CaptionStylePanel'
import { formatDuration } from './formatDuration'
import { useCaptionLanguages } from './useCaptionLanguages'
import type { CaptionLookControls } from './useCaptionLook'

export type CaptionPanel = 'language' | 'content' | 'style'
type ActiveState = Exclude<InterpretationSessionState, { phase: 'idle' }>

const CONTENTS: readonly { readonly value: InterpretationCaptionContent; readonly labelKey: string }[] = [
  { value: 'bilingual', labelKey: 'interpretation.caption.content.bilingual' },
  { value: 'translation', labelKey: 'interpretation.caption.content.translation' },
  { value: 'original', labelKey: 'interpretation.caption.content.original' }
]

/** The shared menus zoom in; not for people who asked for less motion. */
const STILL = 'motion-reduce:animate-none!'

interface CaptionToolbarProps {
  readonly session: CaptionSession
  readonly state: ActiveState
  readonly message?: CaptionMessage
  readonly look: CaptionLookControls
  /** The menu that is open. The window has to grow before one can open. */
  readonly openPanel?: CaptionPanel
  readonly onPanelChange: (panel: CaptionPanel | undefined) => void
  /** Away from the captions. */
  readonly panelSide: 'top' | 'bottom'
  readonly onPause: () => void
  readonly onResume: () => void
  readonly onStop: () => void
  readonly onDirections: (directions: readonly InterpretationDirection[]) => void
}

export const CaptionToolbar: FC<CaptionToolbarProps> = (props) => {
  const { session, state, message, look, openPanel, onPanelChange, panelSide } = props
  const { t } = useTranslation()
  const languages = useCaptionLanguages(state.engine.id, state.directions)
  const paused = state.phase === 'paused'
  // The language button stays usable then: it has the focus of whoever just chose a language.
  const switching = state.phase === 'switching'
  const pauseLabel = paused ? t('interpretation.caption.action.resume') : t('interpretation.caption.action.pause')
  const languageLabel = t('interpretation.caption.action.language', { languages: languages.current.label })
  const listening = state.phase === 'running' || state.phase === 'reconnecting'

  const panel = (name: CaptionPanel) => ({
    open: openPanel === name,
    onOpenChange: (open: boolean) => onPanelChange(open ? name : undefined)
  })

  return (
    <div
      role="toolbar"
      aria-label={t('interpretation.caption.toolbar')}
      onKeyDown={moveFocus}
      className="flex h-10 min-w-0 animate-in items-center gap-0.5 rounded-xl border border-border bg-popover pr-1 pl-3 text-xs text-foreground shadow-md duration-150 fade-in-0 motion-reduce:animate-none">
      <div className="mr-1 min-w-0 leading-4">
        {message && (
          <div className="flex items-center gap-1.5">
            <CaptionMessageIcon icon={message.icon} />
            <span className="truncate" title={message.text}>
              {message.text}
            </span>
          </div>
        )}
        <AudioDestination session={session} engine={state.engine} />
      </div>
      {/* One element for both, so that it keeps the focus. */}
      <Button
        variant={paused ? 'default' : 'ghost'}
        size={paused ? 'sm' : 'icon-sm'}
        aria-label={pauseLabel}
        title={pauseLabel}
        disabled={!listening && !paused}
        onClick={paused ? props.onResume : props.onPause}>
        {paused ? <Play /> : <Pause />}
        {paused && pauseLabel}
      </Button>
      <ToolButton
        icon={Square}
        label={t('interpretation.caption.action.stop')}
        disabled={state.phase === 'stopping'}
        onClick={props.onStop}
      />
      <DropdownMenu modal={false} {...panel('language')}>
        <DropdownMenuTrigger asChild>
          {/* Gives way first when the window is narrow, so that the destination of the audio stays readable. */}
          <Button
            variant="ghost"
            size="sm"
            className="min-w-7 shrink-[999] px-1.5"
            aria-label={languageLabel}
            title={languageLabel}
            disabled={!listening && !paused && !switching}>
            <Languages />
            <span className="max-w-40 truncate">{languages.current.label}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side={panelSide} align="center" className={STILL}>
          <DropdownMenuRadioGroup
            value={languages.current.key}
            onValueChange={(key) => {
              const option = languages.options.find((candidate) => candidate.key === key)
              if (option) props.onDirections(option.directions)
            }}>
            {languages.options.map(({ key, label }) => (
              <DropdownMenuRadioItem key={key} value={key} disabled={switching}>
                {label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu modal={false} {...panel('content')}>
        <DropdownMenuTrigger asChild>
          <ToolButton icon={Captions} label={t('interpretation.caption.action.content')} />
        </DropdownMenuTrigger>
        <DropdownMenuContent side={panelSide} align="center" className={STILL}>
          <DropdownMenuRadioGroup
            value={look.look.content}
            onValueChange={(content) => look.save({ content: content as InterpretationCaptionContent })}>
            {CONTENTS.map(({ value, labelKey }) => (
              <DropdownMenuRadioItem key={value} value={value}>
                {t(labelKey)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <Popover {...panel('style')}>
        <PopoverTrigger asChild>
          <ToolButton icon={ALargeSmall} label={t('interpretation.caption.action.style')} />
        </PopoverTrigger>
        <PopoverContent
          side={panelSide}
          align="end"
          aria-label={t('interpretation.caption.action.style')}
          className={cn('max-h-(--radix-popover-content-available-height) overflow-y-auto', STILL)}>
          <CaptionStylePanel {...look} />
        </PopoverContent>
      </Popover>
    </div>
  )
}

/** The native tooltip is not cut off by this small window. */
const ToolButton: FC<Omit<ComponentProps<typeof Button>, 'children'> & { icon: LucideIcon; label: string }> = ({
  icon: Icon,
  label,
  ...props
}) => (
  <Button variant="ghost" size="icon-sm" aria-label={label} title={label} {...props}>
    <Icon />
  </Button>
)

/** Always visible with the toolbar: people have to know whether their audio leaves this computer. */
const AudioDestination: FC<{ session: CaptionSession; engine: ActiveState['engine'] }> = ({ session, engine }) => {
  const { t } = useTranslation()
  const Icon = engine.kind === 'cloud' ? Cloud : Laptop
  return (
    <div className="flex items-center gap-1.5 text-muted-foreground" title={engine.name}>
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="truncate">
        {engine.kind === 'cloud'
          ? t('interpretation.caption.audio.cloud', { service: engine.service })
          : t('interpretation.caption.audio.local')}
      </span>
      <span aria-hidden="true">·</span>
      <span className="tabular-nums">{formatDuration(useElapsedMs(session))}</span>
    </div>
  )
}

function useElapsedMs({ clock, clockAt }: CaptionSession): number {
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    if (!clock.running) return
    const timer = setInterval(() => setNow(performance.now()), 500)
    return () => clearInterval(timer)
  }, [clock.running])
  return clock.elapsedMs + (clock.running ? Math.max(0, now - clockAt) : 0)
}

function moveFocus(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
  const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled)')]
  const index = buttons.indexOf(document.activeElement as HTMLElement)
  // The key was pressed inside an open menu.
  if (index === -1) return
  event.preventDefault()
  buttons.at((index + (event.key === 'ArrowRight' ? 1 : -1)) % buttons.length)?.focus()
}
