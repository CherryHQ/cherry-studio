import { memo } from 'react'

import type { DiffReviewTarget } from '@cherrystudio/protocol/ui/diff'
import type { AgentTurnDiffSummary } from '@renderer/components/chat/messages/tools/model/agentTurnDiffModel'
import { TurnDiffFileCardSection } from '@renderer/components/chat/messages/tools/shared/MessageFileCard'

export interface AgentTurnDiffBarProps {
  summary: Pick<AgentTurnDiffSummary, 'turnId' | 'files' | 'partial' | 'totalAdditions' | 'totalDeletions'>
  onReview: (target: DiffReviewTarget) => void
}

export const AgentTurnDiffBar = memo(function AgentTurnDiffBar({ summary, onReview }: AgentTurnDiffBarProps) {
  return (
    <TurnDiffFileCardSection
      turnId={summary.turnId}
      files={summary.files}
      partial={summary.partial}
      totalAdditions={summary.totalAdditions}
      totalDeletions={summary.totalDeletions}
      onReview={onReview}
    />
  )
})
