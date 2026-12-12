import type { ComponentProps } from 'react'

import { AgentWebUiControl } from '@renderer/components/localAgent/AgentWebUiControl'
import { CodeCli } from '@shared/types/codeCli'

import { useManagedLocalAgentDetails } from '../hooks/useManagedLocalAgentDetails'
import type { OpenClawStartupErrorState } from '../hooks/useOpenClawGatewayController'
import { CodeCliDialogs } from './CodeCliDialogs'
import { LocalAgentDetails } from './LocalAgentDirectory'
import { OpenClawStartupErrorAlert } from './OpenClawStartupErrorAlert'

export function ManagedLocalAgentDetails({
  tool,
  openClawStartupErrorState,
  ...props
}: ComponentProps<typeof LocalAgentDetails> & {
  tool: CodeCli.DEEPSEEK_HARNESS | CodeCli.OPENCLAW
  /** Owned by the page so the error survives the details remount on agent-row selection. */
  openClawStartupErrorState?: OpenClawStartupErrorState
}) {
  const { modelList, webUi, dialogs } = useManagedLocalAgentDetails(tool, openClawStartupErrorState)
  return (
    <LocalAgentDetails
      {...props}
      modelList={modelList}
      renderActions={(config, disabled) => (
        <AgentWebUiControl
          disabled={disabled || (!webUi.running && !webUi.hasOwnedProcess && (!config.enabled || !webUi.canLaunch))}
          running={webUi.running}
          hasOwnedProcess={webUi.hasOwnedProcess}
          pending={webUi.pending}
          onStart={webUi.onLaunch}
          onStop={webUi.canStop ? webUi.onStop : undefined}
          onOpen={webUi.onOpen}
        />
      )}>
      {tool === CodeCli.OPENCLAW && webUi.startupError && (
        <OpenClawStartupErrorAlert
          startupError={webUi.startupError}
          onCopy={() => void webUi.onCopyStartupError?.()}
          onDismiss={() => webUi.onDismissStartupError?.()}
        />
      )}
      <CodeCliDialogs {...dialogs} />
    </LocalAgentDetails>
  )
}
