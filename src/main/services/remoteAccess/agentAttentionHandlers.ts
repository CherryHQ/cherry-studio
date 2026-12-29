import type { AttentionMethod } from '@cherrystudio/remote-protocol/agent'

import { listAttention, syncCatalog } from './agentAttentionQueries'
import type { AgentHandlerContext, AgentHandlerMap } from './agentHandlerContext'
import type { RemoteCatalogTracker } from './RemoteCatalogTracker'

/** Both handlers stay synchronous so `requireAgent()` and read execution cannot suffer a TOCTOU revocation gap. */
export function createAttentionHandlers(
  ctx: AgentHandlerContext,
  catalogTracker: RemoteCatalogTracker
): AgentHandlerMap<AttentionMethod> {
  return {
    'agent.attention.list': (params) => listAttention(ctx.hub, catalogTracker, params),
    'agent.catalog.sync': (params) => syncCatalog(catalogTracker, params)
  }
}
