import { CornerDownLeft, FileText, Languages, Lightbulb, MessageSquare } from 'lucide-react'
import type { Dispatch, SetStateAction } from 'react'
import { useImperativeHandle, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ScrollArea } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

interface FeatureMenusProps {
  text: string
  setRoute: Dispatch<SetStateAction<'translate' | 'summary' | 'chat' | 'explanation' | 'home'>>
  onSendMessage: (prompt?: string) => void
}

export interface FeatureMenusRef {
  nextFeature: () => void
  prevFeature: () => void
  useFeature: () => void
  resetSelectedIndex: () => void
}

const FeatureMenus = ({
  ref,
  text,
  setRoute,
  onSendMessage
}: FeatureMenusProps & { ref?: React.RefObject<FeatureMenusRef | null> }) => {
  const { t } = useTranslation()
  const [selectedIndex, setSelectedIndex] = useState(0)

  const features = useMemo(
    () => [
      {
        icon: <MessageSquare className="size-4 text-foreground" />,
        title: t('quickAssistant.feature.chat'),
        active: true,
        onClick: () => {
          if (text) {
            setRoute('chat')
            onSendMessage()
          }
        }
      },
      {
        icon: <Languages className="size-4 text-foreground" />,
        title: t('quickAssistant.feature.translate'),
        onClick: () => text && setRoute('translate')
      },
      {
        icon: <FileText className="size-4 text-foreground" />,
        title: t('quickAssistant.feature.summary'),
        onClick: () => {
          if (text) {
            setRoute('summary')
            onSendMessage(t('prompts.summarize'))
          }
        }
      },
      {
        icon: <Lightbulb className="size-4 text-foreground" />,
        title: t('quickAssistant.feature.explanation'),
        onClick: () => {
          if (text) {
            setRoute('explanation')
            onSendMessage(t('prompts.explanation'))
          }
        }
      }
    ],
    [onSendMessage, setRoute, t, text]
  )

  useImperativeHandle(ref, () => ({
    nextFeature() {
      setSelectedIndex((prev) => (prev < features.length - 1 ? prev + 1 : 0))
    },
    prevFeature() {
      setSelectedIndex((prev) => (prev > 0 ? prev - 1 : features.length - 1))
    },
    useFeature() {
      features[selectedIndex].onClick?.()
    },
    resetSelectedIndex() {
      setSelectedIndex(0)
    }
  }))

  return (
    // Padding keeps the rows' halos inside the scroll clip; the margin cancels it.
    <ScrollArea className="-m-[3px] h-auto shrink-0 [-webkit-app-region:no-drag]">
      <div className="flex cursor-pointer flex-col gap-1 p-[3px]">
        {features.map((feature, index) => (
          <button
            type="button"
            key={index}
            onClick={feature.onClick}
            className={cn(
              'flex w-full cursor-pointer flex-row items-center gap-3 rounded-lg border-0 bg-transparent px-4 py-2 text-left transition-[color] select-none [-webkit-app-region:no-drag] hover:bg-accent',
              index === selectedIndex && 'bg-accent',
              // Focus stays in the input; forced colors drop the fill, so outline the selected row.
              index === selectedIndex && 'forced-colors:outline-2'
            )}>
            <span className="flex shrink-0 items-center justify-center">{feature.icon}</span>
            <span className="m-0 flex-1 text-sm text-foreground">{feature.title}</span>
            {index === selectedIndex && <CornerDownLeft className="size-4 text-muted-foreground" />}
          </button>
        ))}
      </div>
    </ScrollArea>
  )
}
FeatureMenus.displayName = 'FeatureMenus'

export default FeatureMenus
