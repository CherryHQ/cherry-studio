import {
  AgentToolsType,
  type ResolvedAgentToolPresentation,
  type WebFetchToolInput,
  type WebFetchToolOutput
} from '../shared/agentToolTypes'
import { TruncatedIndicator } from '../shared/GenericTools'
import { truncateOutput } from '../shared/truncateOutput'
import ToolHeader from '../ToolHeader'

function WebFetchHeader({ input }: { input?: WebFetchToolInput }) {
  return <ToolHeader toolName={AgentToolsType.WebFetch} args={input} variant="collapse-label" showStatus={false} />
}

function WebFetchBody({ output }: { output?: WebFetchToolOutput }) {
  const { data: truncatedOutput, isTruncated, originalLength } = truncateOutput(output)

  return (
    <div>
      <div>{truncatedOutput}</div>
      {isTruncated && <TruncatedIndicator originalLength={originalLength} />}
    </div>
  )
}

export function WebFetchTool({
  input,
  output
}: {
  input?: WebFetchToolInput
  output?: WebFetchToolOutput
}): ResolvedAgentToolPresentation {
  const hasBody = output !== undefined && output !== null && output !== ''

  return {
    key: AgentToolsType.WebFetch,
    header: <WebFetchHeader input={input} />,
    renderBody: hasBody ? () => <WebFetchBody output={output} /> : undefined
  }
}
