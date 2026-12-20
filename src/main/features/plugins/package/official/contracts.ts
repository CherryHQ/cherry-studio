import * as z from 'zod'

import upstream from './agentPlugins.schema.json'

export const namespace = 'com.cherryai.studio'
export const schemaBase = 'https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/schema-v1.0.0'
export const extensionId = `${schemaBase}/extension.schema.json`

// Requests only. The host must still check grants and activation at each call.
export const hostCapability = z.enum([
  'agent.context.provide',
  'agent.conversation.embed',
  'agent.sessions.create',
  'agent.turns.submit',
  'agent.sessions.archive',
  'workspace.register'
])

const key = z
  .string()
  .max(128)
  .regex(/^(?!constructor$|prototype$)[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/)
const range = z.string().max(256).regex(/\S/)
export const engines = z.strictObject({ sdk: range, cherry: range })
export const pluginName = z
  .string()
  .max(64)
  .regex(/^cherry\.[a-z0-9][a-z0-9.-]*$/)
export const releaseVersion = z
  .string()
  .max(256)
  .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)

export const nativeEntries = {
  server: `./${namespace}/server/index.mjs`,
  ui: `./${namespace}/ui/index.mjs`
} as const

const extension = z
  .strictObject({
    $schema: z.literal(extensionId),
    engines,
    contracts: z.record(key, range).optional(),
    native: z
      .strictObject({
        server: z.literal(nativeEntries.server).optional(),
        ui: z.literal(nativeEntries.ui).optional()
      })
      .meta({ minProperties: 1 }),
    hostAccess: z.array(hostCapability).meta({ uniqueItems: true }),
    contributes: z
      .strictObject({
        mcpServers: z.record(key, z.strictObject({ kind: z.literal('hosted') })).meta({ minProperties: 1 })
      })
      .optional()
  })
  .meta({
    $id: extensionId,
    dependentSchemas: {
      contributes: { properties: { native: { type: 'object', required: ['server'] } } }
    }
  })

export type OfficialExtension = z.infer<typeof extension>

export const extensionSchema = z.toJSONSchema(extension, { io: 'input' })
export const rootSchema = upstream

const domainLabel = '[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'

// Check every namespace before projecting the native extension, including unknown siblings.
const officialFields = z.object({
  name: pluginName,
  version: releaseVersion,
  extensions: z.object({ [namespace]: z.unknown().nonoptional() }).meta({
    propertyNames: { type: 'string', maxLength: 253, pattern: `^${domainLabel}(?:[.]${domainLabel})+$` }
  })
})

export type OfficialFields = z.infer<typeof officialFields>
export const officialFieldsSchema = z.toJSONSchema(officialFields, { io: 'input' })
