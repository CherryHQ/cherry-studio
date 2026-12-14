import { isEmpty } from 'es-toolkit/compat'
import { ArrowLeftRight } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useEffectEvent, useState, useRef } from 'react'
import { useHotkeys } from 'react-hotkeys-hook'
import { useTranslation } from 'react-i18next'

import { ScrollArea } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import LanguageSelect from '@renderer/components/LanguageSelect'
import { translation } from '@renderer/components/StreamText/settings'
import { StreamFollow } from '@renderer/components/StreamText/StreamFollow'
import { StreamText } from '@renderer/components/StreamText/StreamText'
import { StreamWait } from '@renderer/components/StreamText/StreamWait'
import { useTranslate } from '@renderer/hooks/translate'
import { useDefaultModel } from '@renderer/hooks/useModel'
import { useSmoothStream } from '@renderer/hooks/useSmoothStream'
import { toast } from '@renderer/services/toast'

interface Props {
  text: string
}

const Translate: FC<Props> = ({ text }) => {
  const viewport = useRef<HTMLDivElement>(null)
  const [result, setResult] = useState('')
  const [targetLanguage, setTargetLanguage] = usePreference('feature.translate.mini_window.target_lang')
  const { translateModel } = useDefaultModel()
  const { t } = useTranslation()
  const {
    translate: runTranslate,
    cancel,
    isTranslating
  } = useTranslate({
    loggerContext: 'TranslateWindow',
    onResponse: (text, isComplete) => updateSmoothStream(text, isComplete)
  })
  const {
    reset: resetSmoothStream,
    update: updateSmoothStream,
    pending,
    received
  } = useSmoothStream({
    onUpdate: setResult,
    streamDone: !isTranslating,
    unit: 'phrase'
  })

  const translateCurrentText = useEffectEvent(() => {
    resetSmoothStream('')
    if (!text.trim() || !translateModel) {
      cancel()
      return
    }
    void runTranslate(text, targetLanguage)
  })

  useEffect(() => {
    translateCurrentText()
  }, [text, targetLanguage, translateModel?.id])

  useHotkeys('c', () => {
    if (isTranslating || pending) return
    void navigator.clipboard.writeText(result)
    toast.success(t('message.copy.success'))
  })

  return (
    <div className="flex flex-1 flex-col overflow-hidden p-3 [-webkit-app-region:no-drag]">
      <div className="mb-4 flex w-full flex-row items-center justify-center gap-5">
        <div className="flex h-9 min-w-25 flex-1 items-center rounded-md border border-input bg-muted px-3 text-foreground-disabled text-sm">
          <span className="truncate">{t('translate.any.language')}</span>
        </div>
        <ArrowLeftRight className="size-4 shrink-0 text-muted-foreground" />
        <LanguageSelect
          showSearch
          value={targetLanguage}
          className="min-w-32.5 flex-1"
          optionFilterProp="label"
          onChange={async (value) => {
            return await setTargetLanguage(value)
          }}
        />
      </div>
      <div className="relative flex w-full flex-1 overflow-hidden">
        {isEmpty(result) ? (
          isTranslating || pending ? (
            received ? null : (
              <StreamWait />
            )
          ) : (
            <div className="text-foreground-tertiary italic">{t('translate.output.placeholder')}...</div>
          )
        ) : (
          <>
            <ScrollArea
              viewportProps={{ ref: viewport }}
              contentProps={{ className: 'flex flex-col gap-2.5' }}
              className="flex-1">
              <div className="w-full whitespace-pre-wrap break-words">
                <StreamText source={result} live={isTranslating || pending} settings={translation} paced />
              </div>
            </ScrollArea>
            <StreamFollow viewport={viewport} />
          </>
        )}
      </div>
    </div>
  )
}

export default Translate
