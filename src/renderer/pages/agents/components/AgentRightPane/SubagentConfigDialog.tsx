import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, ScrollArea } from '@cherrystudio/ui'
import { SubagentDelegationSection } from '@renderer/components/resourceCatalog/dialogs/components/SubagentDelegationSection'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { useSession, useUpdateSession } from '@renderer/hooks/agent/useSession'
import {
  type AgentSubagentDelegation,
  normalizeSubagentDelegation,
  subagentDelegationEquals
} from '@shared/ai/agentSubagentDelegation'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

function SubagentConfigForm({
  session,
  agent,
  onClose
}: {
  session: AgentSessionEntity
  agent: AgentEntity
  onClose: () => void
}) {
  const { t } = useTranslation()
  const { updateSession } = useUpdateSession()
  const persisted = normalizeSubagentDelegation(session.subagentDelegation ?? undefined, agent.id)
  const [draft, setDraft] = useState<AgentSubagentDelegation | undefined>(() => persisted)
  const [saving, setSaving] = useState(false)
  const [dialogContentElement, setDialogContentElement] = useState<HTMLDivElement | null>(null)

  const dirty = !subagentDelegationEquals(normalizeSubagentDelegation(draft, agent.id), persisted)

  const handleSave = async () => {
    setSaving(true)
    try {
      const normalized = normalizeSubagentDelegation(draft, agent.id)
      const updated = await updateSession({
        id: session.id,
        subagentDelegation: normalized ?? null
      })
      if (updated) onClose()
    } finally {
      setSaving(false)
    }
  }

  return (
    <DialogContent
      ref={setDialogContentElement}
      size="lg"
      data-testid="subagent-config-dialog"
      className="flex max-h-[85vh] flex-col">
      <DialogHeader>
        <DialogTitle>{t('library.config.agent.subagents.title')}</DialogTitle>
      </DialogHeader>
      <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'pr-2' }}>
        <SubagentDelegationSection
          value={draft}
          onChange={setDraft}
          excludeAgentId={agent.id}
          primaryPresetId={agent.type === 'local' ? agent.localRuntime?.presetId : undefined}
          disabled={saving}
          portalContainer={dialogContentElement}
        />
      </ScrollArea>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button type="button" disabled={saving || !dirty} onClick={() => void handleSave()}>
          {t('common.save')}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}

export function SubagentConfigDialog({
  open,
  onOpenChange,
  sessionId,
  agentId
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  agentId: string
}) {
  const { t } = useTranslation()
  const { session } = useSession(open ? sessionId : null)
  const { agent } = useAgent(open ? agentId : null)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {session && agent ? (
        <SubagentConfigForm key={session.id} session={session} agent={agent} onClose={() => onOpenChange(false)} />
      ) : (
        <DialogContent size="lg" data-testid="subagent-config-dialog">
          <DialogHeader>
            <DialogTitle>{t('library.config.agent.subagents.title')}</DialogTitle>
          </DialogHeader>
        </DialogContent>
      )}
    </Dialog>
  )
}
