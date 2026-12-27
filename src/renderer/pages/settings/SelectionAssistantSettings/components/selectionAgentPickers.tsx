import { Bot, ChevronDown, CircleSlash } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import { AgentSelector } from '@renderer/components/resourceCatalog/selectors'
import { WorkspaceIcon } from '@renderer/components/resourceCatalog/WorkspaceIcon'
import { WorkspaceSelector } from '@renderer/components/resourceCatalog/WorkspaceSelector'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { getSelectionAgentIssue, SELECTION_AGENT_ISSUE_HINT_KEYS } from '@renderer/utils/selectionAction'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'

interface SelectionAgentPickerProps {
  value: string | null
  onChange: (agentId: string | null) => void
  invalid?: boolean
}

export const SelectionAgentPicker: FC<SelectionAgentPickerProps> = ({ value, onChange, invalid }) => {
  const { t } = useTranslation()
  const { agents, isLoading } = useAgents()
  const agent = agents.find((candidate) => candidate.id === value)
  const issue = value && !isLoading ? getSelectionAgentIssue(agent) : null

  return (
    <>
      <AgentSelector
        value={value}
        onChange={onChange}
        align="start"
        mountStrategy="lazy-keep"
        trigger={
          <Button type="button" variant="outline" className="w-full justify-start" aria-invalid={invalid || undefined}>
            {agent ? (
              <span aria-hidden="true">
                <AssistantAvatarImage
                  src={agent.avatarSrc}
                  alt=""
                  size={16}
                  animated={false}
                  fallback={getAgentAvatarFromConfiguration(agent.configuration, undefined, agent.id)}
                />
              </span>
            ) : (
              <Bot />
            )}
            <span className="min-w-0 flex-1 truncate text-left">
              {agent?.name ?? t('selection.settings.user_modal.agent.hint')}
            </span>
            <ChevronDown />
          </Button>
        }
      />
      {issue && <div className="text-warning text-xs">{t(SELECTION_AGENT_ISSUE_HINT_KEYS[issue])}</div>}
    </>
  )
}

interface SelectionWorkspacePickerProps {
  value: AgentSessionWorkspaceSource
  onChange: (workspace: AgentSessionWorkspaceSource) => void
}

export const SelectionWorkspacePicker: FC<SelectionWorkspacePickerProps> = ({ value, onChange }) => {
  const { t } = useTranslation()
  const { data: workspaces, refetch } = useQuery('/agent-workspaces')
  useDataChange('/agent-workspaces', () => void refetch())
  const workspaceId = value.type === AGENT_WORKSPACE_TYPE.USER ? value.workspaceId : null
  const selectedWorkspace =
    workspaceId !== null ? workspaces?.find((workspace) => workspace.id === workspaceId) : undefined
  const label =
    workspaceId === null ? t('agent.session.workspace_selector.no_project') : (selectedWorkspace?.name ?? workspaceId)

  return (
    <WorkspaceSelector
      value={workspaceId}
      onChange={(nextId) =>
        onChange(
          nextId === null
            ? { type: AGENT_WORKSPACE_TYPE.SYSTEM }
            : { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: nextId }
        )
      }
      align="start"
      trigger={
        <Button type="button" variant="outline" className="w-full justify-start">
          {workspaceId === null ? (
            <CircleSlash />
          ) : (
            <WorkspaceIcon workspaceId={selectedWorkspace?.id} icon={selectedWorkspace?.icon} size={16} />
          )}
          <span className="min-w-0 flex-1 truncate text-left">{label}</span>
          <ChevronDown />
        </Button>
      }
    />
  )
}
