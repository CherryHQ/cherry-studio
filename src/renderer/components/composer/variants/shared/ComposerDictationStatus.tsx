import { useTranslation } from 'react-i18next'

import { useDictationLauncher } from '@renderer/components/composer/tools/definitions/dictationTool'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import type { DictationSnapshot } from '@renderer/services/voice'
import { cn } from '@renderer/utils/style'

export const DICTATION_CAPTURING_PHASES: readonly string[] = ['starting', 'recording', 'stopping', 'transcribing']

export function DictationTranscript({
  transcript,
  className,
  live
}: {
  transcript: NonNullable<DictationSnapshot['transcript']>
  className?: string
  live?: boolean
}) {
  return (
    <span role={live ? 'status' : undefined} className={cn('truncate', className)} title={transcript.text}>
      {transcript.text.slice(0, transcript.provisionalStart)}
      <span className="text-muted-foreground">{transcript.text.slice(transcript.provisionalStart)}</span>
    </span>
  )
}

/**
 * Recording time and caption in the free space after the composer's tools. It gives way to every control:
 * whatever does not fit wraps below the one visible line, first the caption or phase, then the time.
 */
export function ComposerDictationStatus() {
  const { t } = useTranslation()
  const minimalHome = useIsMinimalHome()
  const { launcher, snapshot } = useDictationLauncher(t)
  if (launcher.hidden || !launcher.suffix || !DICTATION_CAPTURING_PHASES.includes(snapshot.phase)) return null

  // The voice button announces the caption; minimal mode shows it in the editor or the tooltip.
  const caption = minimalHome || snapshot.transcriptInTarget ? undefined : snapshot.transcript

  return (
    <div
      data-slot="dictation-status"
      aria-hidden
      // The negative margin cancels the toolbar gap. The empty first item lets even the time wrap out of sight.
      className="-ml-1.5 flex h-4 min-w-0 flex-1 flex-row-reverse flex-wrap gap-x-1.5 overflow-hidden text-xs whitespace-nowrap text-muted-foreground before:h-4 before:content-['']">
      <span className="tabular-nums">{launcher.suffix}</span>
      {caption ? (
        <DictationTranscript transcript={caption} className="max-w-64 grow basis-24 text-end text-foreground" />
      ) : (
        <span>{launcher.description}</span>
      )}
    </div>
  )
}
