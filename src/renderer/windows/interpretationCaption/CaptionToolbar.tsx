import {
  ALargeSmall,
  Captions,
  Languages,
  Laptop,
  type LucideIcon,
  Pause,
  Play,
  ScrollText,
  Square
} from 'lucide-react'
import { type ComponentProps, type FC, type KeyboardEvent, type ReactElement, useEffect, useState } from 'react'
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
  PopoverTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { type CaptionSession, elapsedAt } from '@renderer/components/interpretation/captionSession'
import { engineName } from '@renderer/components/interpretation/engineName'
import { formatDuration } from '@renderer/components/interpretation/formatDuration'
import type { CaptionLookControls } from '@renderer/components/interpretation/useCaptionLook'
import { OverflowTooltip } from '@renderer/components/OverflowTooltip'
import { cn } from '@renderer/utils/style'
import type { InterpretationDirection, InterpretationSessionState } from '@shared/ai/interpretation'
import type { InterpretationCaptionContent } from '@shared/data/preference/preferenceTypes'

import { CaptionLanguagePanel } from './CaptionLanguagePanel'
import { CaptionMessageIcon, type CaptionMessage } from './CaptionNoticeBar'
import { CaptionStylePanel } from './CaptionStylePanel'
import { STILL, TOOLTIP_DELAY_MS } from './toolbarStyle'
import { useCaptionLanguages } from './useCaptionLanguages'
import { useVoiceSwitch } from './useVoiceSwitch'

export type CaptionPanel = 'language' | 'content' | 'style'
type ActiveState = Exclude<InterpretationSessionState, { phase: 'idle' }>

const CONTENTS: readonly { readonly value: InterpretationCaptionContent; readonly labelKey: string }[] = [
  { value: 'bilingual', labelKey: 'interpretation.caption.content.bilingual' },
  { value: 'translation', labelKey: 'interpretation.caption.content.translation' },
  { value: 'original', labelKey: 'interpretation.caption.content.original' }
]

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
  /** Someone reached the toolbar, so a tooltip may follow. */
  readonly onReach: () => void
  readonly transcriptOpen: boolean
  readonly onTranscript: () => void
  readonly onPause: () => void
  readonly onResume: () => void
  readonly onStop: () => void
  readonly onDirections: (directions: readonly InterpretationDirection[]) => void
}

export const CaptionToolbar: FC<CaptionToolbarProps> = (props) => {
  const { session, state, message, look, openPanel, onPanelChange, panelSide } = props
  const { t } = useTranslation()
  const languages = useCaptionLanguages(state.engine.id, state.directions)
  const voice = useVoiceSwitch()
  const paused = state.phase === 'paused'
  // The language button stays usable then: it has the focus of whoever just chose a language.
  const switching = state.phase === 'switching'
  const pauseLabel = paused ? t('interpretation.caption.action.resume') : t('interpretation.caption.action.pause')
  const languageLabel = t('interpretation.caption.action.language', { languages: languages.label })
  const listening = state.phase === 'running' || state.phase === 'reconnecting'
  // A menu that is open says more than the tooltip of its button.
  const hint = { side: panelSide, quiet: openPanel !== undefined }

  const panel = (name: CaptionPanel) => ({
    open: openPanel === name,
    onOpenChange: (open: boolean) => onPanelChange(open ? name : undefined)
  })

  return (
    <div
      role="toolbar"
      aria-label={t('interpretation.caption.toolbar')}
      onKeyDown={moveFocus}
      onPointerEnter={props.onReach}
      onFocus={props.onReach}
      className="flex h-10 min-w-0 animate-in items-center gap-0.5 rounded-xl border border-border bg-popover pr-1 pl-3 text-xs text-foreground shadow-md duration-150 fade-in-0 motion-reduce:animate-none">
      <div className="mr-1 min-w-11 leading-4">
        {message && (
          <div className="flex items-center gap-1.5">
            <CaptionMessageIcon icon={message.icon} />
            <OverflowTooltip content={message.text} placement={panelSide} delay={TOOLTIP_DELAY_MS} asChild>
              <span className="truncate">{message.text}</span>
            </OverflowTooltip>
          </div>
        )}
        <Hint label={engineName(state.engine, t)} {...hint}>
          <AudioDestination session={session} engine={state.engine} />
        </Hint>
      </div>
      {/* One element for both, so that it keeps the focus. */}
      <Hint label={pauseLabel} {...hint}>
        <Button
          variant={paused ? 'default' : 'ghost'}
          size={paused ? 'sm' : 'icon-sm'}
          aria-label={pauseLabel}
          disabled={!listening && !paused}
          onClick={paused ? props.onResume : props.onPause}>
          {paused ? <Play /> : <Pause />}
          {paused && <span className="@max-xl:hidden">{pauseLabel}</span>}
        </Button>
      </Hint>
      <Hint label={t('interpretation.caption.action.stop')} {...hint}>
        <ToolButton
          icon={Square}
          label={t('interpretation.caption.action.stop')}
          disabled={state.phase === 'stopping'}
          onClick={props.onStop}
        />
      </Hint>
      <Popover {...panel('language')}>
        <Hint label={languageLabel} {...hint}>
          <PopoverTrigger asChild>
            {/* Gives way first when the window is narrow, so that the destination of the audio stays readable. */}
            <Button
              variant="ghost"
              size="sm"
              className="min-w-7 shrink-[999] px-1.5"
              aria-label={languageLabel}
              disabled={!listening && !paused && !switching}>
              <Languages />
              <span className="max-w-40 truncate">{languages.label}</span>
            </Button>
          </PopoverTrigger>
        </Hint>
        <PopoverContent
          side={panelSide}
          align="center"
          aria-label={t('interpretation.caption.language.title')}
          className={cn('w-80', STILL)}>
          <CaptionLanguagePanel languages={languages} busy={switching} onDirections={props.onDirections} />
        </PopoverContent>
      </Popover>
      <DropdownMenu modal={false} {...panel('content')}>
        <Hint label={t('interpretation.caption.action.content')} {...hint}>
          <DropdownMenuTrigger asChild>
            <ToolButton icon={Captions} label={t('interpretation.caption.action.content')} />
          </DropdownMenuTrigger>
        </Hint>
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
      <Hint label={voice.status} {...hint}>
        <ToolButton
          icon={voice.icon}
          label={t('interpretation.settings.spoken.enabled')}
          className={cn(voice.enabled && 'bg-accent')}
          aria-pressed={voice.enabled}
          onClick={voice.toggle}
        />
      </Hint>
      <Popover {...panel('style')}>
        <Hint label={t('interpretation.caption.action.style')} {...hint}>
          <PopoverTrigger asChild>
            <ToolButton icon={ALargeSmall} label={t('interpretation.caption.action.style')} />
          </PopoverTrigger>
        </Hint>
        <PopoverContent
          side={panelSide}
          align="end"
          aria-label={t('interpretation.caption.action.style')}
          className={cn('max-h-(--radix-popover-content-available-height) overflow-y-auto', STILL)}>
          <CaptionStylePanel {...look} />
        </PopoverContent>
      </Popover>
      <Hint label={t('interpretation.caption.transcript.title')} {...hint}>
        <ToolButton
          icon={ScrollText}
          label={t('interpretation.caption.transcript.title')}
          className={cn(props.transcriptOpen && 'bg-accent')}
          aria-expanded={props.transcriptOpen}
          onClick={props.onTranscript}
        />
      </Hint>
    </div>
  )
}

interface HintProps {
  readonly label: string
  readonly side: 'top' | 'bottom'
  readonly quiet: boolean
  readonly children: ReactElement
}

/** `isOpen` instead of `isDisabled`, which would mount the button again and drop its focus. */
const Hint: FC<HintProps> = ({ label, side, quiet, children }) => (
  <Tooltip content={label} placement={side} delay={TOOLTIP_DELAY_MS} isOpen={quiet ? false : undefined} asChild>
    {children}
  </Tooltip>
)

const ToolButton: FC<Omit<ComponentProps<typeof Button>, 'children'> & { icon: LucideIcon; label: string }> = ({
  icon: Icon,
  label,
  ...props
}) => (
  <Button variant="ghost" size="icon-sm" aria-label={label} {...props}>
    <Icon />
  </Button>
)

/**
 * Always visible with the toolbar: people have to know whether their audio leaves this computer. A cloud engine has
 * the mark beside the toolbar for that. A demo hears no audio, so it says that it is one.
 */
const AudioDestination: FC<ComponentProps<'div'> & { session: CaptionSession; engine: ActiveState['engine'] }> = ({
  session,
  engine,
  ...props
}) => {
  const { t } = useTranslation()
  return (
    <div {...props} className="flex items-center gap-1.5 text-muted-foreground">
      {engine.kind === 'local' && (
        <>
          <Laptop aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">
            {engine.demo ? engineName(engine, t) : t('interpretation.caption.audio.local')}
          </span>
          <span aria-hidden="true">·</span>
        </>
      )}
      <span className="tabular-nums">{formatDuration(useElapsedMs(session))}</span>
    </div>
  )
}

function useElapsedMs(session: CaptionSession): number {
  const { running } = session.clock
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(performance.now()), 500)
    return () => clearInterval(timer)
  }, [running])
  return elapsedAt(session, now)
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
