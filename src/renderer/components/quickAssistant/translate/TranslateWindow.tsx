import { ArrowLeftRight } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useEffectEvent, useState, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { ScrollArea } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import LanguageSelect from '@renderer/components/LanguageSelect'
import { translation, StreamFollow, StreamText, StreamWait } from '@renderer/components/StreamText'
import { useTranslate } from '@renderer/hooks/translate'
import { useDefaultModel } from '@renderer/hooks/useModel'
import { useSmoothStream } from '@renderer/hooks/useSmoothStream'

interface Props {
  text: string
  onCopyableResultChange?: (result: string) => void
}

const Translate: FC<Props> = ({ text, onCopyableResultChange }) => {
  const viewport = useRef<HTMLDivElement>(null)
  const requestIdRef = useRef(0)
  const [hasCompletedResult, setHasCompletedResult] = useState(false)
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
    pending
  } = useSmoothStream({
    onUpdate: setResult,
    streamDone: !isTranslating,
    unit: 'phrase'
  })

  const translateCurrentText = useEffectEvent(() => {
    const requestId = ++requestIdRef.current
    setHasCompletedResult(false)
    resetSmoothStream('')
    if (!text.trim() || !translateModel) {
      cancel()
      return
    }
    void runTranslate(text, targetLanguage).then((translated) => {
      if (requestId !== requestIdRef.current) return
      if (translated !== undefined) setHasCompletedResult(true)
    })
  })

  useEffect(() => {
    translateCurrentText()
    return () => {
      requestIdRef.current += 1
    }
  }, [text, targetLanguage, translateModel?.id])

  const copyableResult = hasCompletedResult && !isTranslating && !pending && result.trim() ? result : ''

  useEffect(() => {
    onCopyableResultChange?.(copyableResult)
    return () => onCopyableResultChange?.('')
  }, [copyableResult, onCopyableResultChange])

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
        {!result.trimStart() ? (
          isTranslating || pending ? (
            <StreamWait />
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
