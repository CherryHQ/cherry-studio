import * as z from 'zod'

import { mapWorkerSlots, workerProtocol } from '../../../../../shared/utils/pluginWorkerSlots'
import upstream from './agentPlugins.schema.json'
import distribution from './distribution.json'

export const namespace = 'com.cherryai.studio'
export const distributionRepo = distribution.repository
const schemaRoot = `https://raw.githubusercontent.com/${distributionRepo}/refs/tags/`
export const schemaBase = schemaRoot + distribution.schemaTag
export const communitySchemaBase = schemaRoot + 'schema-v1.0.0'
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

// Community preview inspects entries and hosted declarations without loading them.
const communityExtension = z
  .strictObject({
    $schema: z.literal(`${communitySchemaBase}/extension.schema.json`),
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
    dependentSchemas: {
      contributes: { properties: { native: { type: 'object', required: ['server'] } } }
    }
  })

export const officialPagePath = `${namespace}/apps/index.html`
export const workerEntries = mapWorkerSlots((slot) => `./${namespace}/workers/${slot}.mjs` as const)
export const maxWorkerBytes = 512 * 1024
const contributionId = z.string().regex(/^[a-zA-Z][\w-]{0,95}$/)
// The tag identifies the authoring schema. Only the local contract decides what can execute.
const extensionUrl = new RegExp(
  `^${schemaRoot.replaceAll('.', '\\.')}schema-v1\\.${mainComponent}\\.${mainComponent}/extension\\.schema\\.json$`
)
const extension = z
  .strictObject({
    $schema: z.string().regex(extensionUrl),
    engines,
    native: z.strictObject({ server: z.literal(nativeEntries.server) }),
    hostAccess: z.array(z.enum([...hostCapability.options, 'ui.worker'])).meta({ uniqueItems: true }),
    workers: z
      .strictObject({
        protocol: z.literal(workerProtocol),
        ...mapWorkerSlots((slot) =>
          z.strictObject({ id: contributionId, entry: z.literal(workerEntries[slot]) }).optional()
        )
      })
      .meta({ minProperties: 2 })
      .optional()
  })
  .meta({
    $id: extensionId,
    dependentSchemas: {
      hostAccess: {
        type: 'object',
        if: { properties: { hostAccess: { type: 'array', contains: { const: 'ui.worker' } } } },
        then: { required: ['workers'] },
        else: { properties: { workers: false } }
      }
    }
  })

export type OfficialExtension = z.infer<typeof extension>
export type CommunityExtension = z.infer<typeof communityExtension>
export const extensionSchema = z.toJSONSchema(extension, { io: 'input' })
export const communityExtensionSchema = z.toJSONSchema(communityExtension, { io: 'input' })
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

// Keep the signed catalog readable by hosts that reject unknown fields.
export const approvals = z.strictObject({
  sequence: z.int().positive(),
  entries: z.array(
    z.strictObject({
      pluginId: pluginName,
      version: releaseVersion,
      integrity,
      worker: z.boolean(),
      live: z.boolean()
    })
  )
})
export type ExecutionApprovals = z.infer<typeof approvals>
