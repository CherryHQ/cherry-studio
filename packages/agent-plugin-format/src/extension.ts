import * as z from 'zod'

import { namespace, nativeEntries, officialPagePath, workerEntry } from '@cherrystudio/plugin-sdk/build'

import upstream from './agentPlugins.schema.json'
import distribution from './distribution.json'
import {
  mapWorkerSlots,
  maxWorkerViews,
  workerProtocol,
  workerProtocolV2,
  workerSlots,
  workerViewIdPattern,
  type WorkerSlot
} from './workerSlots'

export { namespace, nativeEntries, officialPagePath }
export const distributionRepo = distribution.repository
const schemaRoot = `https://raw.githubusercontent.com/${distributionRepo}/refs/tags/`
export const schemaBase = schemaRoot + distribution.schemaTag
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

export const requestedAccess = z.enum([
  ...hostCapability.options,
  'model.generate',
  'model.image.generate',
  'ui.worker',
  'agent.list',
  'agent.sessions.get',
  'workspace.list'
])
export type RequestedAccess = z.infer<typeof requestedAccess>

/** Current host SDK contract version supported by this Cherry Studio build. */
export const hostSdkVersion = '1.2.0'

/** Minimum host SDK contract version required for workers.protocol = 2 named Worker views. */
export const workerProtocolV2MinSdk = '1.2.0'

/** Minimum host SDK contract version required for each hostAccess capability. */
export const hostAccessMinSdk = {
  'agent.context.provide': '1.0.0',
  'agent.conversation.embed': '1.0.0',
  'agent.sessions.create': '1.0.0',
  'agent.turns.submit': '1.0.0',
  'agent.sessions.archive': '1.0.0',
  'workspace.register': '1.0.0',
  'model.generate': '1.1.0',
  'model.image.generate': '1.1.0',
  'ui.worker': '1.0.0',
  'agent.list': '1.0.0',
  'agent.sessions.get': '1.0.0',
  'workspace.list': '1.0.0'
} as const satisfies Record<RequestedAccess, string>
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

export const workerEntries = mapWorkerSlots(workerEntry)
export const maxWorkerBytes = 512 * 1024
export const workerViewId = z.string().regex(workerViewIdPattern)
const workerViewPath = new RegExp(`^\\./${namespace.replaceAll('.', '\\.')}/workers/[a-zA-Z][\\w-]{0,95}\\.mjs$`)
const contributionId = workerViewId
const workersV1 = z
  .strictObject({
    protocol: z.literal(workerProtocol),
    ...mapWorkerSlots((slot) =>
      z.strictObject({ id: contributionId, entry: z.literal(workerEntries[slot]) }).optional()
    )
  })
  .meta({ minProperties: 2 })
const workersV2 = z.strictObject({
  protocol: z.literal(workerProtocolV2),
  views: z
    .array(z.strictObject({ id: workerViewId, entry: z.string().regex(workerViewPath) }))
    .min(1)
    .max(maxWorkerViews)
    .meta({ uniqueItems: true })
})
// The tag identifies the authoring schema. Only the local contract decides what can execute.
const extensionUrl = new RegExp(
  `^${schemaRoot.replaceAll('.', '\\.')}schema-v1\\.${mainComponent}\\.${mainComponent}/extension\\.schema\\.json$`
)
const extension = z
  .strictObject({
    $schema: z.string().regex(extensionUrl),
    engines,
    native: z.strictObject({ server: z.literal(nativeEntries.server) }),
    hostAccess: z.array(requestedAccess).meta({ uniqueItems: true }),
    workers: z.union([workersV1, workersV2]).optional()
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

export type PluginExtension = z.infer<typeof extension>
export interface DeclaredWorkerView {
  id: string
  entry: string
  slot?: WorkerSlot
}

export function declaredWorkerViews(workers: PluginExtension['workers']): DeclaredWorkerView[] {
  if (!workers) return []
  if (workers.protocol === workerProtocolV2) {
    return workers.views.map((view) => ({ id: view.id, entry: view.entry }))
  }
  const views: DeclaredWorkerView[] = []
  for (const slot of workerSlots) {
    const worker = workers[slot]
    if (worker) views.push({ id: worker.id, entry: worker.entry, slot })
  }
  return views
}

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

export const communityName = z
  .string()
  .max(64)
  .regex(/^(?!(?:cherry|cherrystudio|builtin)\.)[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9.-]*$/)
export const communityFieldsSchema = z.toJSONSchema(officialFields.extend({ name: communityName }), { io: 'input' })

export type ManifestFields = z.infer<typeof officialFields>
export const officialFieldsSchema = z.toJSONSchema(officialFields, { io: 'input' })
