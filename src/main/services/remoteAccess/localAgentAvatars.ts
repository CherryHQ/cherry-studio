import { readFile } from 'node:fs/promises'

import * as z from 'zod'

import { application } from '@application'
import { agentAvatarSchema, type AgentAvatar, type AgentResult } from '@cherrystudio/remote-protocol/agent'
import { loggerService } from '@logger'
import { usesLocalRuntimeDefaultAvatar } from '@shared/ai/localAgent'
import type { AgentConfiguration } from '@shared/data/api/schemas/agents'
import type { AgentType } from '@shared/data/types/agent'

import { avatarDigest, buildLocalAgentAvatarAssets, MAX_LOCAL_AGENT_AVATAR_BYTES } from './localAgentAvatarAssets'

const webpAvatarSchema = agentAvatarSchema.extend({ mediaType: z.literal('image/webp') })
const manifestSchema = z.object({ fallback: webpAvatarSchema, presets: z.record(z.string(), webpAvatarSchema) })
const logger = loggerService.withContext('RemoteAgentAvatars')
const assetPath = (filename: string) => application.getPath('feature.agents.remote_avatar_assets', filename)

async function loadAvatarCatalog() {
  let json: string
  try {
    json = await readFile(assetPath('manifest.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const { manifest, assets } = await buildLocalAgentAvatarAssets(
      application.getPath('feature.agents.local_avatar_sources')
    )
    return { manifest, digests: new Set(assets.keys()), assets }
  }
  const manifest = manifestSchema.parse(JSON.parse(json))
  const digests = new Set<string>()
  for (const { lightDigest, darkDigest } of [manifest.fallback, ...Object.values(manifest.presets)]) {
    digests.add(lightDigest)
    if (darkDigest) digests.add(darkDigest)
  }
  return { manifest, digests, assets: new Map<string, Buffer>() }
}

let catalog: Promise<Awaited<ReturnType<typeof loadAvatarCatalog>> | undefined> | undefined

function getAvatarCatalog() {
  return (catalog ??= loadAvatarCatalog().catch((error) => {
    catalog = undefined
    logger.warn('Could not load Remote Agent avatar catalog', error as Error)
    return undefined
  }))
}

export async function resolveRemoteAgentAvatar(agent: {
  type: AgentType
  localRuntime?: { presetId?: string }
  avatarSrc?: string
  avatarFileId?: string
  configuration?: AgentConfiguration | null
}): Promise<AgentAvatar | undefined> {
  if (!usesLocalRuntimeDefaultAvatar(agent)) return undefined
  const loaded = await getAvatarCatalog()
  if (!loaded) return undefined
  const { manifest } = loaded
  const presetId = agent.localRuntime?.presetId
  return presetId && Object.hasOwn(manifest.presets, presetId) ? manifest.presets[presetId] : manifest.fallback
}

export async function readRemoteAgentAvatar(digest: string): Promise<AgentResult<'agent.avatars.read'> | undefined> {
  const loaded = await getAvatarCatalog()
  if (!loaded?.digests.has(digest)) return undefined
  const { assets } = loaded
  let bytes = assets.get(digest)
  if (!bytes) {
    try {
      bytes = await readFile(assetPath(`${digest}.webp`))
      if (!bytes.length || bytes.length > MAX_LOCAL_AGENT_AVATAR_BYTES || avatarDigest(bytes) !== digest) {
        throw new Error(`Invalid Remote Agent avatar asset: ${digest}`)
      }
      assets.set(digest, bytes)
    } catch (error) {
      logger.warn('Could not read Remote Agent avatar', { digest, error })
      return undefined
    }
  }
  return { digest, mediaType: 'image/webp', dataBase64: bytes.toString('base64'), byteLength: bytes.length }
}
