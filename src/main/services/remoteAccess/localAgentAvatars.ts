import { readFile } from 'node:fs/promises'

import * as z from 'zod'

import { application } from '@application'
import { agentAvatarSchema, type AgentAvatar, type AgentResult } from '@cherrystudio/remote-protocol/agent'
import type { AgentType } from '@shared/data/types/agent'

import { avatarDigest, buildLocalAgentAvatarAssets, MAX_LOCAL_AGENT_AVATAR_BYTES } from './localAgentAvatarAssets'

const webpAvatarSchema = agentAvatarSchema.extend({ mediaType: z.literal('image/webp') })
const manifestSchema = z.object({ fallback: webpAvatarSchema, presets: z.record(z.string(), webpAvatarSchema) })

async function loadAvatarCatalog() {
  const assetPath = (filename: string) => application.getPath('feature.agents.remote_avatar_assets', filename)
  let json: string
  try {
    json = await readFile(assetPath('manifest.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return buildLocalAgentAvatarAssets(application.getPath('feature.agents.local_avatar_sources'))
  }
  const manifest = manifestSchema.parse(JSON.parse(json))
  const digests = new Set<string>()
  for (const { lightDigest, darkDigest } of [manifest.fallback, ...Object.values(manifest.presets)]) {
    digests.add(lightDigest)
    if (darkDigest) digests.add(darkDigest)
  }
  const entries = await Promise.all(
    [...digests].map(async (digest) => {
      const bytes = await readFile(assetPath(`${digest}.webp`))
      if (!bytes.length || bytes.length > MAX_LOCAL_AGENT_AVATAR_BYTES || avatarDigest(bytes) !== digest) {
        throw new Error(`Invalid Remote Agent avatar asset: ${digest}`)
      }
      return [digest, bytes] as const
    })
  )
  return { manifest, assets: new Map(entries) }
}

let catalog: ReturnType<typeof loadAvatarCatalog> | undefined

function getAvatarCatalog() {
  return (catalog ??= loadAvatarCatalog().catch((error) => {
    catalog = undefined
    throw error
  }))
}

export async function resolveRemoteAgentAvatar(agent: {
  type: AgentType
  localRuntime?: { presetId?: string }
}): Promise<AgentAvatar | undefined> {
  if (agent.type !== 'local') return undefined
  const { manifest } = await getAvatarCatalog()
  const presetId = agent.localRuntime?.presetId
  return presetId && Object.hasOwn(manifest.presets, presetId) ? manifest.presets[presetId] : manifest.fallback
}

export async function readRemoteAgentAvatar(digest: string): Promise<AgentResult<'agent.avatars.read'> | undefined> {
  const { assets } = await getAvatarCatalog()
  const bytes = assets.get(digest)
  if (bytes) return { digest, mediaType: 'image/webp', dataBase64: bytes.toString('base64'), byteLength: bytes.length }
  return undefined
}
