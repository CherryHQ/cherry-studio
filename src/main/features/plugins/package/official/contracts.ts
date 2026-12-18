import * as z from 'zod'

import upstream from './agentPlugins.schema.json'
import distribution from './distribution.json'

export const namespace = 'com.cherryai.studio'
export const distributionRepo = distribution.repository
export const schemaBase = `https://raw.githubusercontent.com/${distributionRepo}/${distribution.schemaTag}`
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

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const id = pluginName.meta({ allOf: [rootSchema.properties.name] })

// The catalog describes the signed payload. Key selection and signature verification belong to the release verifier.
export const catalog = z.strictObject({
  sequence: z.int().positive(),
  expiresAt: z.int().positive().describe('UTC Unix time in seconds'),
  releases: z.array(
    z.strictObject({
      pluginId: id,
      version: releaseVersion,
      channel: z.enum(['stable', 'preview']),
      sourceSha: z.string().regex(/^[0-9a-f]{40}$/),
      platform: z.enum([
        'universal',
        'darwin-arm64',
        'darwin-x64',
        'linux-x64',
        'linux-arm64',
        'win32-x64',
        'win32-arm64'
      ]),
      engines,
      capabilityDigest: digest,
      assetUrl: z
        .string()
        .regex(
          new RegExp(
            String.raw`^https://github\.com/${distributionRepo.replaceAll('.', '\\.').replaceAll('/', '\\/')}/releases/download/cherry\.[a-z0-9.-]+-v[0-9][a-zA-Z0-9.-]*/cherry\.[a-z0-9.-]+-[0-9][a-zA-Z0-9.-]*\.cherry$`
          )
        ),
      length: z.int().positive(),
      sha256: digest
    })
  ),
  minimumSafeVersions: z.record(id, releaseVersion),
  revocations: z.array(z.strictObject({ pluginId: id, sha256: digest }))
})

export type Catalog = z.infer<typeof catalog>
export type Release = Catalog['releases'][number]
export const catalogSchema = z.toJSONSchema(catalog, { io: 'input' })
