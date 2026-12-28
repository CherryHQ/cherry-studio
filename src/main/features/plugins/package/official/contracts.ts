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
// The CLI keeps a version only when semver.valid(version) === version: no leading zeros, no empty
// prerelease identifier, no build metadata and no main component above Number.MAX_SAFE_INTEGER.
const mainComponent =
  '(?:0|[1-9]\\d{0,14}|[1-8]\\d{15}|900[0-6]\\d{12}|90070\\d{11}|90071[0-8]\\d{10}|900719[0-8]\\d{9}' +
  '|9007199[01]\\d{8}|90071992[0-4]\\d{7}|900719925[0-3]\\d{6}|9007199254[0-6]\\d{5}|90071992547[0-3]\\d{4}' +
  '|9007199254740[0-8]\\d{2}|90071992547409[0-8]\\d|900719925474099[01])'
const prereleaseIdentifier = '(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)'
export const releaseVersion = z
  .string()
  .max(256)
  .regex(
    new RegExp(
      `^${mainComponent}\\.${mainComponent}\\.${mainComponent}(?:-${prereleaseIdentifier}(?:\\.${prereleaseIdentifier})*)?$`
    )
  )

export const nativeEntries = {
  server: `./${namespace}/server/index.mjs`,
  ui: `./${namespace}/ui/index.mjs`
} as const

const extension = z
  .strictObject({
    $schema: z.literal(extensionId),
    engines,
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

// The published 1.0 schema remains immutable. Only the official channel may opt in to the 1.1 contract.
export const workerExtensionId =
  'https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/refs/tags/schema-v1.1.0/extension.schema.json'
export const workerEntries = {
  summary: `./${namespace}/workers/summary.mjs`,
  header: `./${namespace}/workers/header.mjs`
} as const
export const maxWorkerBytes = 512 * 1024
const contributionId = z.string().regex(/^[a-zA-Z][\w-]{0,95}$/)
const workerExtension = extension
  .extend({
    $schema: z.literal(workerExtensionId),
    native: z.strictObject({ server: z.literal(nativeEntries.server), ui: z.never().optional() }),
    hostAccess: z
      .array(z.enum([...hostCapability.options, 'ui.worker']))
      .meta({ uniqueItems: true, contains: { const: 'ui.worker' } }),
    workers: z
      .strictObject({
        protocol: z.literal(1),
        summary: z.strictObject({ id: contributionId, entry: z.literal(workerEntries.summary) }).optional(),
        header: z.strictObject({ id: contributionId, entry: z.literal(workerEntries.header) }).optional()
      })
      .meta({ minProperties: 2 })
  })
  .meta({ $id: workerExtensionId })

export type OfficialExtension = (z.infer<typeof extension> & { workers?: never }) | z.infer<typeof workerExtension>
export const workerExtensionSchema = z.toJSONSchema(workerExtension, { io: 'input' })

export const extensionSchema = z.toJSONSchema(extension, { io: 'input' })
export const rootSchema = upstream

export function manifestRootSchema(community = false) {
  const filename = community ? 'community.schema.json' : 'plugin.schema.json'
  const id = `${schemaBase}/${filename}`
  return {
    ...rootSchema,
    $id: id,
    properties: {
      ...rootSchema.properties,
      $schema: {
        enum: [rootSchema.$id, id, `../${filename}`],
        description: rootSchema.properties.$schema.description
      }
    }
  }
}

const domainLabel = '[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'

// Check every namespace before projecting the native extension, including unknown siblings.
const officialFields = z.object({
  name: pluginName,
  version: releaseVersion,
  extensions: z.object({ [namespace]: z.unknown().nonoptional() }).meta({
    propertyNames: { type: 'string', maxLength: 253, pattern: `^${domainLabel}(?:[.]${domainLabel})+$` }
  })
})

export const communityName = z
  .string()
  .max(64)
  .regex(/^(?!(?:cherry|cherrystudio|builtin)\.)[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9.-]*$/)
export const communityFieldsSchema = z.toJSONSchema(officialFields.extend({ name: communityName }), { io: 'input' })

export type OfficialFields = z.infer<typeof officialFields>
export const officialFieldsSchema = z.toJSONSchema(officialFields, { io: 'input' })

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const integrity = z.string().regex(/^sha512-[a-zA-Z0-9+/]{86}==$/)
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
          /^https:\/\/registry\.npmjs\.org\/@cherrystudio\/official-[a-z0-9.-]+\/-\/official-[a-zA-Z0-9.-]+\.tgz$/
        ),
      integrity,
      tarballLength: z.int().positive()
    })
  ),
  minimumSafeVersions: z.record(id, releaseVersion),
  revocations: z.array(z.strictObject({ pluginId: id, integrity }))
})

export type Catalog = z.infer<typeof catalog>
export type Release = Catalog['releases'][number]
export const catalogSchema = z.toJSONSchema(catalog, { io: 'input' })
