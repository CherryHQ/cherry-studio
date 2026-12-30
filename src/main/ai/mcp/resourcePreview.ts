/**
 * Bounded resource read for the composer.
 *
 * The renderer only needs enough of a resource to decide between inlining it and attaching a
 * reference, so the cap belongs here rather than after the whole payload has crossed IPC: a
 * multi-megabyte resource used to be serialized into the renderer in full just to be discarded.
 */

import { application } from '@application'
import type { McpResource } from '@cherrystudio/protocol/domain/mcp'
import type { OutputFor } from '@shared/ipc/types'
import { clampSurrogateBoundary } from '@shared/utils/text'

import type { McpInteractionContext } from './connections/McpConnection'
import type { HostedMount } from './hostedMount'

export async function readMcpResourcePreview({
  serverId,
  uri,
  maxChars,
  signal,
  refresh,
  mount,
  interactionContext
}: {
  serverId: string
  uri: string
  maxChars: number
  signal?: AbortSignal
  refresh?: boolean
  mount?: HostedMount
  interactionContext?: McpInteractionContext
}): Promise<OutputFor<'mcp.server.read_resource_preview'>> {
  const { contents } = await application
    .get('McpRuntimeService')
    .getResource({ serverId, uri, signal, mount, interactionContext, cacheMode: refresh ? 'refresh' : 'use' })
  const text = contents
    .map((content: McpResource) => content.text ?? '')
    .filter(Boolean)
    .join('\n')

  return {
    text: text.slice(0, clampSurrogateBoundary(text, maxChars)),
    totalChars: text.length,
    mimeType: contents[0]?.mimeType,
    isBinary: !text && contents.some((content: McpResource) => !!content.blob)
  }
}
