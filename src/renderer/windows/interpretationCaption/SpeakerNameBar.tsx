import { X } from 'lucide-react'
import { type FC, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input } from '@cherrystudio/ui'
import { SpeakerDot } from '@renderer/components/interpretation/CaptionFlow'
import { type CaptionSpeaker, MAX_SPEAKER_NAME_LENGTH } from '@shared/ai/interpretation'

interface SpeakerNameBarProps {
  readonly speaker: CaptionSpeaker
  /** An empty name takes the name away. */
  readonly onSave: (name: string) => void
  readonly onClose: () => void
}

/** Asks for the name of a speaker, in the place of the toolbar. It stays while people look it up in another window. */
export const SpeakerNameBar: FC<SpeakerNameBarProps> = ({ speaker, onSave, onClose }) => {
  const { t } = useTranslation()
  const [name, setName] = useState(speaker.name ?? '')
  const numbered = t('interpretation.caption.speaker', { number: speaker.number })

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        onSave(name.trim())
      }}
      onKeyDown={(event) => {
        // In an input method, Escape only takes back what is not committed yet.
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) onClose()
      }}
      className="flex h-10 min-w-0 animate-in items-center gap-2 rounded-xl border border-border bg-popover pr-1 pl-3 text-xs text-foreground shadow-md duration-150 fade-in-0 motion-reduce:animate-none">
      <SpeakerDot number={speaker.number} />
      <Input
        autoFocus
        aria-label={t('interpretation.caption.speaker_name', { speaker: numbered })}
        placeholder={numbered}
        maxLength={MAX_SPEAKER_NAME_LENGTH}
        value={name}
        onChange={(event) => setName(event.target.value)}
        onFocus={(event) => event.target.select()}
        className="h-7 w-44 px-2 text-xs"
      />
      <div className="flex shrink-0 items-center gap-0.5">
        <Button type="submit" size="sm">
          {t('common.save')}
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label={t('common.close')} onClick={onClose}>
          <X />
        </Button>
      </div>
    </form>
  )
}
