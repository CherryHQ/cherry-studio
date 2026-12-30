import { describe, expect, expectTypeOf, it } from 'vitest'
import type * as z from 'zod'

import type * as Public from '@cherrystudio/protocol/domain/mcp'
import type { McpAutomationSchemas } from '@shared/data/api/schemas/mcpAutomations'
import type { McpServerSchema } from '@shared/data/types/mcpServer'
import type { InputFor, OutputFor } from '@shared/ipc/types'

import { mcpRequestSchemas } from '../mcp'

const origin = { serverId: 'docs', serverName: 'Documents' }

describe('MCP catalog IPC schemas', () => {
  it('exposes the public MCP types through the actual host routes', () => {
    type Routes = {
      owner: NonNullable<InputFor<'mcp.server.list_prompts'>['owner']>
      server: Pick<z.output<typeof McpServerSchema>, keyof Public.McpServer>
      instructions: NonNullable<OutputFor<'mcp.server.get_instructions'>>
      prompt: OutputFor<'mcp.server.list_prompts'>[number]
      resource: OutputFor<'mcp.server.list_resources'>[number]
      template: OutputFor<'mcp.server.list_resource_templates'>[number]
      skill: OutputFor<'mcp.server.list_skills'>[number]
      event: OutputFor<'mcp.events.list_catalog'>[number]
      subscription: McpAutomationSchemas['/mcp-event-subscriptions']['GET']['response'][number]
      task: McpAutomationSchemas['/mcp-tasks']['GET']['response'][number]
      detail: NonNullable<McpAutomationSchemas['/mcp-tasks/:id']['GET']['response']>
    }
    type Business = {
      owner: Public.McpSessionOwner
      server: Public.McpServer
      instructions: Public.McpServerInstructions
      prompt: Public.McpPrompt
      resource: Public.McpResource
      template: Public.McpResourceTemplate
      skill: Public.McpSkillEntry
      event: Public.McpEventCatalogItem
      subscription: Public.McpEventSubscriptionSummary
      task: Public.McpTaskSummary
      detail: Public.McpTaskDetail
    }
    expectTypeOf<Routes>().toExtend<Business>()
    expectTypeOf<Business>().toExtend<Routes>()
    expectTypeOf<Routes['resource']>().not.toHaveProperty('blobRef')
  })

  it('keeps local tool-output file references out of the server catalog', () => {
    const resource: Public.McpResource = { ...origin, name: 'Guide', uri: 'docs://guide' }
    const blobRef = { fileEntryId: 'local', mimeType: 'text/plain', bytes: 4 }
    expect(mcpRequestSchemas['mcp.server.list_resources'].output.parse([{ ...resource, blobRef }])).toEqual([resource])
  })

  it('reports webhook-only events without offering a desktop delivery mode', () => {
    const output = mcpRequestSchemas['mcp.events.list_catalog'].output
    const event: Public.McpEventCatalogItem = {
      ...origin,
      name: 'changed',
      delivery: ['webhook'],
      supported: false,
      preferredMode: null
    }
    expect(output.parse([event])).toEqual([event])
    expect(output.safeParse([{ ...event, preferredMode: 'webhook' }]).success).toBe(false)
  })

  it('validates resource templates as a catalog array with server attribution', () => {
    const output = mcpRequestSchemas['mcp.server.list_resource_templates'].output
    const template = { ...origin, name: 'document', uriTemplate: 'docs://documents/{id}' }
    expect(output.parse([template])).toEqual([template])
    expect(output.safeParse({ resourceTemplates: [template] }).success).toBe(false)
    expect(output.safeParse([{ ...origin, name: 'document', uri: 'docs://documents/1' }]).success).toBe(false)
    expect(output.safeParse([{ name: 'document', uriTemplate: 'docs://documents/{id}' }]).success).toBe(false)
  })

  it('rejects malformed prompt and resource fields instead of passing untyped payloads', () => {
    const prompts = mcpRequestSchemas['mcp.server.list_prompts'].output
    const resources = mcpRequestSchemas['mcp.server.list_resources'].output
    const prompt = { ...origin, id: 'prompt', name: 'explain', arguments: [{ name: 'subject', required: true }] }
    const resource = { ...origin, name: 'document', uri: 'docs://documents/1', size: 42 }
    expect(prompts.parse([prompt])).toEqual([prompt])
    expect(prompts.safeParse([{ ...prompt, serverId: undefined }]).success).toBe(false)
    expect(resources.parse([resource])).toEqual([resource])
    expect(prompts.safeParse([{ ...prompt, arguments: [{ name: 'subject', required: 'yes' }] }]).success).toBe(false)
    expect(resources.safeParse([{ ...resource, uri: 42 }]).success).toBe(false)
  })

  it('requires string prompt arguments and SDK-valid prompt messages', () => {
    const route = mcpRequestSchemas['mcp.server.get_prompt']
    expect(route.input.safeParse({ serverId: 'docs', name: 'explain', args: { subject: 'MCP' } }).success).toBe(true)
    expect(route.input.safeParse({ serverId: 'docs', name: 'explain', args: { subject: 42 } }).success).toBe(false)
    const result = { messages: [{ role: 'user', content: { type: 'text', text: 'Explain MCP' } }] }
    expect(route.output.parse(result)).toEqual(result)
    expect(route.output.safeParse({ messages: [{ role: 'user', content: { type: 'text' } }] }).success).toBe(false)
  })

  it('validates non-empty serverId and callbackUrl on submit_oauth_callback', () => {
    const route = mcpRequestSchemas['mcp.server.submit_oauth_callback']
    expect(
      route.input.safeParse({
        serverId: 'srv-1',
        callbackUrl: 'http://127.0.0.1:12346/oauth/callback?code=c&state=s'
      }).success
    ).toBe(true)
    expect(route.input.safeParse({ serverId: '', callbackUrl: 'http://127.0.0.1/cb?code=c' }).success).toBe(false)
    expect(route.input.safeParse({ serverId: 'srv-1', callbackUrl: '' }).success).toBe(false)
  })
})
