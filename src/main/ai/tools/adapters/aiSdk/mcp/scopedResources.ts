/** Read published resources/templates or embedded contents already received in this conversation. */

import { randomUUID } from 'node:crypto'

import { isAbortError } from '@ai-sdk/provider-utils'
import { UriTemplate } from '@modelcontextprotocol/client'

import { application } from '@application'
import { fileEntryService } from '@data/services/FileEntryService'
import { loggerService } from '@logger'
import { isToolOutputMediaEntry } from '@main/ai/contextBuild/toolMediaStore'
import type { McpInteractionContext } from '@main/ai/mcp/connections/McpConnection'
import { mcpToolResourceKey } from '@main/ai/messages/mcpToolResources'
import { atomicWriteFile, decodeTextBufferIfText, mimeToExt } from '@main/utils/file'
import type {
  McpResourceEntry,
  McpResourceListOutput,
  McpResourceReadResult,
  McpResourceSavedBlob
} from '@shared/ai/builtinTools'
import type { McpServer } from '@shared/data/types/mcpServer'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import type { McpResource } from '@shared/types/mcp'

const logger = loggerService.withContext('scopedMcpResources')

export interface ReadScopedMcpResourceOptions {
  serverId: string
  uri: string
  offset?: number
  /** Max characters this page may return; the caller passes the request's tool-output cap. */
  charCap: number
  signal?: AbortSignal
  interactionContext?: McpInteractionContext
  embeddedResources?: ReadonlyMap<string, McpResource>
}

function toResourceEntry(resource: McpResource): McpResourceEntry {
  return {
    serverId: resource.serverId,
    serverName: resource.serverName,
    uri: resource.uri,
    name: resource.name || resource.uri,
    description: resource.description,
    mimeType: resource.mimeType
  }
}

/** Every resource the given servers publish. A server that fails to list is logged and skipped; cancellations rethrow. */
export async function listScopedMcpResources(
  servers: readonly McpServer[],
  signal?: AbortSignal
): Promise<McpResourceListOutput> {
  signal?.throwIfAborted()
  const catalog = application.get('McpCatalogService')
  const results = await Promise.allSettled(
    servers.map(async (server) => {
      const [resources, resourceTemplates] = await Promise.all([
        signal ? catalog.listResources(server.id, signal) : catalog.listResources(server.id),
        signal ? catalog.listResourceTemplates(server.id, signal) : catalog.listResourceTemplates(server.id)
      ])
      return { resources: resources.map(toResourceEntry), resourceTemplates }
    })
  )
  signal?.throwIfAborted()
  const listings = results.flatMap((result, index) => {
    if (result.status === 'fulfilled') return [result.value]
    if (isAbortError(result.reason)) throw result.reason
    logger.warn('Failed to list resources for an MCP server', {
      serverId: servers[index].id,
      error: result.reason
    })
    return []
  })
  return {
    resources: listings.flatMap((listing) => listing.resources),
    resourceTemplates: listings.flatMap((listing) => listing.resourceTemplates)
  }
}

async function hydrateResourceBlobRef(content: McpResource): Promise<McpResource> {
  if (content.blob !== undefined || !content.blobRef) return content
  try {
    const entry = fileEntryService.findById(content.blobRef.fileEntryId)
    if (!entry || !isToolOutputMediaEntry(entry)) return content
    const { content: bytes } = await application
      .get('FileManager')
      .read(content.blobRef.fileEntryId, { encoding: 'binary' })
    return { ...content, blob: Buffer.from(bytes).toString('base64') }
  } catch (error) {
    logger.warn('Failed to hydrate externalized MCP resource blobRef', {
      fileEntryId: content.blobRef.fileEntryId,
      uri: content.uri,
      error: error instanceof Error ? error.message : String(error)
    })
    return content
  }
}

async function persistResourceBlob(content: McpResource & { blob: string }): Promise<McpResourceSavedBlob> {
  const data = Buffer.from(content.blob, 'base64')
  const mimeType = content.mimeType || 'application/octet-stream'
  const extension = mimeToExt(mimeType.split(';')[0].trim()) ?? 'bin'
  const blobSavedTo = AbsoluteFilePathSchema.parse(
    application.getPath('feature.mcp.resource_results.temp', `${randomUUID()}.${extension}`)
  )
  await atomicWriteFile(blobSavedTo, data, { mode: 0o600 })
  return {
    uri: content.uri,
    mimeType: content.mimeType,
    blobSavedTo,
    text: `Binary content (${mimeType}, ${data.byteLength} bytes) saved to ${blobSavedTo}.`
  }
}

export async function readScopedMcpResource(
  servers: readonly McpServer[],
  { serverId, uri, offset = 0, charCap, signal, interactionContext, embeddedResources }: ReadScopedMcpResourceOptions
): Promise<McpResourceReadResult> {
  signal?.throwIfAborted()
  const embedded = embeddedResources?.get(mcpToolResourceKey(serverId, uri))
  const server =
    servers.find((candidate) => candidate.id === serverId) ??
    (embedded && { id: embedded.serverId, name: embedded.serverName })
  if (!server) {
    return { error: `MCP server ${serverId} is not available in this conversation.` }
  }

  // Embedded resources are already in the conversation; only remote reads require catalog admission.
  if (!embedded) {
    let published = false
    try {
      const catalog = application.get('McpCatalogService')
      const resources = await (signal ? catalog.listResources(server.id, signal) : catalog.listResources(server.id))
      signal?.throwIfAborted()
      published = resources.some((resource) => resource.uri === uri)
      if (!published) {
        const templates = await (signal
          ? catalog.listResourceTemplates(server.id, signal)
          : catalog.listResourceTemplates(server.id))
        signal?.throwIfAborted()
        published = templates.some(({ uriTemplate }) => {
          try {
            return new UriTemplate(uriTemplate).match(uri) !== null
          } catch {
            return false
          }
        })
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      logger.warn('Failed to list resources while validating a read', { serverId: server.id, error })
      return { error: `Could not reach ${server.name} to verify ${uri}.` }
    }
    if (!published) {
      return { error: `${server.name} does not publish ${uri}. Call mcp_resource_list first.` }
    }
  }

  try {
    signal?.throwIfAborted()
    const rawContents = embedded
      ? [embedded]
      : (
          await application
            .get('McpRuntimeService')
            .getResource({ serverId: server.id, uri, signal, interactionContext })
        ).contents
    signal?.throwIfAborted()
    const contents = await Promise.all(rawContents.map(hydrateResourceBlobRef))
    const full = contents
      .map(
        (content: McpResource) =>
          content.text ?? (content.blob ? decodeTextBufferIfText(Buffer.from(content.blob, 'base64')) : '') ?? ''
      )
      .filter(Boolean)
      .join('\n')
    const blobs = await Promise.all(
      contents
        .filter((content: McpResource): content is McpResource & { blob: string } => typeof content.blob === 'string')
        .map(persistResourceBlob)
    )
    const start = Math.min(offset, full.length)
    const text = full.slice(start, start + charCap)
    const end = start + text.length
    return {
      uri,
      serverId: server.id,
      serverName: server.name,
      mimeType: contents[0]?.mimeType,
      text,
      totalChars: full.length,
      ...(end < full.length && { nextOffset: end }),
      ...(blobs.length > 0 && { blobs })
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    logger.warn('Failed to read or persist an MCP resource', { serverId: server.id, uri, error })
    return { error: `Failed to read ${uri} from ${server.name}: ${(error as Error).message}` }
  }
}
