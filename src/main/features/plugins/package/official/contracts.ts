import * as z from 'zod'

import { engines, pluginName, releaseVersion, rootSchema } from '@cherrystudio/agent-plugin-format/extension'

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
