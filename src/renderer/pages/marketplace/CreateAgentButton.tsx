import { Plus } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { ResourceCreateWizard } from '@renderer/components/resourceCatalog/dialogs/create'
import { useAgentMutations } from '@renderer/hooks/resourceCatalog'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { buildCreateAgentCommand } from '@shared/ai/agentCreateCommand'

export function CreateAgentButton() {
  const { t } = useTranslation()
  const { createAgent, isCreatingAgent } = useAgentMutations()
  const [open, setOpen] = useState(false)
  // Mounted from the first open on, so the wizard's edit dialog outlives the wizard closing.
  const [mounted, setMounted] = useState(false)
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        className="h-8.5 shrink-0 gap-1.5 rounded-full px-3.5"
        onClick={() => {
          setMounted(true)
          setOpen(true)
        }}>
        <Plus className="size-4" aria-hidden />
        {t('library.config.dialogs.create.submit')}
      </Button>
      {mounted ? (
        <ResourceCreateWizard
          kind="agent"
          open={open}
          isSubmitting={isCreatingAgent}
          onOpenChange={(next) => {
            if (!isCreatingAgent) setOpen(next)
          }}
          onSubmit={async (values) => (await createAgent(buildCreateAgentCommand(values))).id}
          onStartConversation={(agentId) => openRoute('/app/agents', { agentId })}
        />
      ) : null}
    </>
  )
}
