import type { MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'

import { SegmentedControl } from '@cherrystudio/ui'
import type { AgentConversationMode } from '@renderer/pages/agents/routeSearch'
import { cn } from '@renderer/utils/style'

export interface ConversationModeSwitchProps {
  value: AgentConversationMode
  onValueChange: (mode: AgentConversationMode) => void
  onOpenInNewTab?: (mode: AgentConversationMode) => void
  disabled?: boolean
  className?: string
}

function resolveClickedMode(target: EventTarget | null): AgentConversationMode | null {
  if (!(target instanceof Element)) return null
  const modeEl =
    target.closest<HTMLElement>('[data-mode]') ?? target.closest('button')?.querySelector<HTMLElement>('[data-mode]')
  const modeAttr = modeEl?.dataset.mode
  if (modeAttr === 'chat' || modeAttr === 'work') return modeAttr
  const buttonEl = target.closest<HTMLButtonElement>('button[value]')
  const buttonValue = buttonEl?.getAttribute('value')
  if (buttonValue === 'chat' || buttonValue === 'work') return buttonValue
  return null
}

export function ConversationModeSwitch({
  value,
  onValueChange,
  onOpenInNewTab,
  disabled,
  className
}: ConversationModeSwitchProps) {
  const { t } = useTranslation()

  const handleClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    if (disabled || !onOpenInNewTab || (!event.metaKey && !event.ctrlKey)) return
    const targetMode = resolveClickedMode(event.target)
    if (!targetMode) return
    event.preventDefault()
    event.stopPropagation()
    onOpenInNewTab(targetMode)
  }

  const handleAuxClick = (event: MouseEvent<HTMLDivElement>) => {
    if (disabled || !onOpenInNewTab || event.button !== 1) return
    const targetMode = resolveClickedMode(event.target)
    if (!targetMode) return
    event.preventDefault()
    event.stopPropagation()
    onOpenInNewTab(targetMode)
  }

  return (
    <div
      data-ui="agent.mode-switch"
      onClickCapture={handleClickCapture}
      onAuxClick={handleAuxClick}
      className={cn('inline-flex items-center [-webkit-app-region:no-drag]', className)}>
      <SegmentedControl<AgentConversationMode>
        size="sm"
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        aria-label={t('agent.session.group.conversation')}
        className="rounded-full p-0.5 [&_[data-radix-collection-item]]:rounded-full [&_[data-radix-collection-item]]:px-4"
        options={[
          { value: 'chat', label: <span data-mode="chat">{t('common.chat')}</span> },
          { value: 'work', label: <span data-mode="work">{t('title.work')}</span> }
        ]}
      />
    </div>
  )
}
