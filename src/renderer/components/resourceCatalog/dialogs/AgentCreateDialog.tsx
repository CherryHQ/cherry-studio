import { useCallback } from 'react'

import { loggerService } from '@logger'
import {
  ResourceCreateWizard,
  type ResourceCreateWizardValues
} from '@renderer/components/resourceCatalog/dialogs/create'
import { useAgentMutations } from '@renderer/hooks/resourceCatalog'
import { buildCreateAgentCommand } from '@shared/ai/agentCreateCommand'
import type { UniqueModelId } from '@shared/data/types/model'

const logger = loggerService.withContext('AgentCreateDialog')

type AgentCreateDialogProps = {
  open: boolean
  initialModelId?: UniqueModelId
  onOpenChange: (open: boolean) => void
  /** The result page's "Start conversation"; the Agent already exists when it runs. */
  onStartConversation: (agentId: string) => void | Promise<void>
}

export function AgentCreateDialog({ open, onOpenChange, onStartConversation, initialModelId }: AgentCreateDialogProps) {
  const { createAgent, isCreatingAgent } = useAgentMutations()

  const handleSubmitCreate = useCallback(
    async (values: ResourceCreateWizardValues) => {
      try {
        const created = await createAgent(buildCreateAgentCommand(values))
        return created.id
      } catch (error) {
        logger.error('Failed to create agent', error as Error)
        throw error
      }
    },
    [createAgent]
  )

  return (
    <ResourceCreateWizard
      kind="agent"
      initialModelId={initialModelId}
      open={open}
      isSubmitting={isCreatingAgent}
      onOpenChange={onOpenChange}
      onSubmit={handleSubmitCreate}
      onStartConversation={(agentId) => void onStartConversation(agentId)}
    />
  )
}
