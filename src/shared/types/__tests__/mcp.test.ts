import { expect, expectTypeOf, it } from 'vitest'
import type * as z from 'zod'

import type * as Public from '@cherrystudio/protocol/domain/mcp'
import type { McpServerSchema } from '@shared/data/types/mcpServer'

import {
  McpPromptSchema,
  type McpResourceSchema,
  type McpResourceTemplateSchema,
  type McpSessionOwnerSchema,
  type McpServerInstructionsSchema
} from '../mcp'
import { McpEventCatalogItemSchema, type McpEventSubscriptionSummarySchema } from '../mcpEvents'
import type { McpSkillEntrySchema } from '../mcpSkills'
import type { McpTaskDetailSchema, McpTaskSummarySchema } from '../mcpTasks'

it('keeps the public business types and host validators mutually assignable', () => {
  type Host = {
    owner: z.output<typeof McpSessionOwnerSchema>
    server: Pick<z.output<typeof McpServerSchema>, keyof Public.McpServer>
    instructions: z.output<typeof McpServerInstructionsSchema>
    prompt: z.output<typeof McpPromptSchema>
    resource: z.output<typeof McpResourceSchema>
    template: z.output<typeof McpResourceTemplateSchema>
    skill: z.output<typeof McpSkillEntrySchema>
    event: z.output<typeof McpEventCatalogItemSchema>
    subscription: z.output<typeof McpEventSubscriptionSummarySchema>
    task: z.output<typeof McpTaskSummarySchema>
    detail: z.output<typeof McpTaskDetailSchema>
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
  expectTypeOf<Host>().toExtend<Business>()
  expectTypeOf<Business>().toExtend<Host>()

  const origin = { serverId: 'one', serverName: 'Docs' }
  const prompt: Public.McpPrompt = { ...origin, id: 'p1', name: 'review' }
  expect(McpPromptSchema.parse(prompt)).toEqual(prompt)
  expect(McpPromptSchema.safeParse({ ...prompt, serverId: undefined }).success).toBe(false)
  expect(
    McpEventCatalogItemSchema.safeParse({
      ...origin,
      name: 'changed',
      delivery: ['webhook'],
      supported: false,
      preferredMode: 'webhook'
    }).success
  ).toBe(false)
})
