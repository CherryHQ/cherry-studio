import { useTranslation } from 'react-i18next'

import { SegmentedControl } from '@cherrystudio/ui'
import type { AgentConversationMode } from '@renderer/pages/agents/routeSearch'
import { cn } from '@renderer/utils/style'

export interface ConversationModeSwitchProps {
  value: AgentConversationMode
  onValueChange: (mode: AgentConversationMode) => void
  disabled?: boolean
  className?: string
}

export function ConversationModeSwitch({ value, onValueChange, disabled, className }: ConversationModeSwitchProps) {
  const { t } = useTranslation()

  return (
    <div data-ui="agent.mode-switch" className={cn('inline-flex items-center [-webkit-app-region:no-drag]', className)}>
      <SegmentedControl<AgentConversationMode>
        size="sm"
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        aria-label={t('agent.session.group.conversation')}
        className="rounded-full p-0.5 [&_[data-radix-collection-item]]:rounded-full [&_[data-radix-collection-item]]:px-4"
        options={[
          { value: 'chat', label: t('common.chat') },
          { value: 'work', label: t('title.work') }
        ]}
      />
    </div>
  )
}
