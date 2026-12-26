import crypto from 'node:crypto'

import type { McpServer } from '@shared/data/types/mcpServer'

/** Connection identity shared by MCP dispatch and approvals. Keep the key in Main. */
export function getMcpServerKey(server: McpServer): string {
  const fingerprint = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        type: server.type,
        baseUrl: server.baseUrl,
        command: server.command,
        args: Array.isArray(server.args) ? server.args : [],
        registryUrl: server.registryUrl,
        dxtPath: server.dxtPath,
        cwd: server.cwd || server.dxtPath,
        env: server.env,
        headers: server.headers
      })
    )
    .digest('hex')

  return JSON.stringify({
    id: server.id,
    fingerprint
  })
}
