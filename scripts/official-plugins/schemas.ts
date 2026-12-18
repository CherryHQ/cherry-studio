import * as z from 'zod'

import {
  engines,
  extensionId,
  extensionSchema,
  namespace,
  officialFieldsSchema,
  pluginName,
  releaseVersion,
  rootSchema,
  schemaBase
} from '../../src/main/features/plugins/package/official/contracts'
import { parseOfficialManifest } from '../../src/main/features/plugins/package/official/manifest'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const id = pluginName.meta({ allOf: [rootSchema.properties.name] })

// The catalog describes the signed payload. Key selection and signature verification belong to the release verifier.
const catalog = z.strictObject({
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
          /^https:\/\/github\.com\/CherryHQ\/cherry-studio-plugins\/releases\/download\/cherry\.[a-z0-9.-]+-v[0-9][a-zA-Z0-9.-]*\/cherry\.[a-z0-9.-]+-[0-9][a-zA-Z0-9.-]*\.cherry$/
        ),
      length: z.int().positive(),
      sha256: digest
    })
  ),
  minimumSafeVersions: z.record(id, releaseVersion),
  revocations: z.array(z.strictObject({ pluginId: id, sha256: digest }))
})

const baseExtension = {
  $schema: extensionId,
  engines: { sdk: '^1.0.0', cherry: '>=2.3.0 <3' },
  native: { ui: `./${namespace}/ui/index.mjs` },
  hostAccess: []
}
const sample = {
  $schema: rootSchema.$id,
  name: 'cherry.sample',
  version: '1.0.0',
  extensions: { [namespace]: baseExtension }
}

const github = {
  ...sample,
  name: 'cherry.github',
  displayName: 'GitHub',
  extensions: {
    [namespace]: {
      ...baseExtension,
      contracts: { 'vcs.git': '^1.0.0' },
      native: { ...baseExtension.native, server: `./${namespace}/server/index.mjs` },
      hostAccess: [
        'agent.context.provide',
        'agent.conversation.embed',
        'agent.sessions.create',
        'agent.turns.submit',
        'agent.sessions.archive',
        'workspace.register'
      ],
      contributes: { mcpServers: { review: { kind: 'hosted' } } }
    }
  }
}

export function generateSchemas(): Map<string, string> {
  // Inline both contracts so the editor can validate a manifest without fetching nested schema URLs.
  const embedded = { ...extensionSchema }
  const fields = { ...officialFieldsSchema }
  delete fields.$schema
  delete embedded.$schema
  delete embedded.$id
  const plugin = {
    ...rootSchema,
    $id: `${schemaBase}/plugin.schema.json`,
    title: 'Cherry Studio official plugin',
    allOf: [
      fields,
      { type: 'object', properties: { extensions: { type: 'object', properties: { [namespace]: embedded } } } }
    ]
  }
  const files = {
    'extension.schema.json': extensionSchema,
    'plugin.schema.json': plugin,
    'catalog.schema.json': { ...z.toJSONSchema(catalog, { io: 'input' }), $id: `${schemaBase}/catalog.schema.json` },
    'examples/minimal.json': sample,
    'examples/github.json': github
  }
  const contents = Object.entries(files).map(([path, value]) => [path, JSON.stringify(value, null, 2) + '\n'] as const)
  for (const [path, text] of contents) {
    if (path.startsWith('examples/')) parseOfficialManifest(text)
  }
  return new Map(contents)
}
