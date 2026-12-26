import { Wrench } from 'lucide-react'

import type { ToolCallIdentity } from '../model/toolCallView'
import { TOOL_HEADER_UI } from '../ToolHeader'
import { McpMark } from './ProviderMark'

export function ToolIdentity({ identity, label }: { identity: ToolCallIdentity; label?: string }) {
  const { mcp, displayName } = identity
  // Captured names and server IDs alone do not prove a first-party installation.
  const icon = mcp ? <McpMark connector={mcp.connector} /> : (TOOL_HEADER_UI[displayName]?.icon ?? <Wrench size={14} />)
  return (
    <>
      <span aria-hidden className="inline-flex shrink-0 items-center text-muted-foreground">
        {icon}
      </span>
      {mcp ? (
        <span className="min-w-0 truncate" title={mcp.serverName + ' : ' + mcp.toolName}>
          {mcp.serverName || mcp.serverId} : {label ?? mcp.toolName}
        </span>
      ) : (
        <span className="truncate">{label ?? displayName}</span>
      )}
    </>
  )
}
