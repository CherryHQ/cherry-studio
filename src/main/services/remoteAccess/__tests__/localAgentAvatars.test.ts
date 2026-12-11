import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { type AgentAvatar, agentAvatarSchema } from '@cherrystudio/remote-protocol/agent'
import { LOCAL_AGENT_PRESETS } from '@shared/ai/localAgent'

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

describe('Local Agent avatar catalog', () => {
  beforeEach(() => {
    vi.resetModules()
  })
  afterEach(() => vi.restoreAllMocks())

  it('rasterizes every preset and the custom terminal fallback when build assets are absent', async () => {
    const { readRemoteAgentAvatar, resolveRemoteAgentAvatar } = await import('../localAgentAvatars')
    const fallback = agentAvatarSchema.parse(await resolveRemoteAgentAvatar({ type: 'local' }))
    expect(await resolveRemoteAgentAvatar({ type: 'local', localRuntime: { presetId: 'toString' } })).toEqual(fallback)
    expect(await resolveRemoteAgentAvatar({ type: 'claude-code' })).toBeUndefined()

    const descriptors = new Map<string, AgentAvatar>()
    for (const { id } of LOCAL_AGENT_PRESETS) {
      const avatar = agentAvatarSchema.parse(
        await resolveRemoteAgentAvatar({ type: 'local', localRuntime: { presetId: id } })
      )
      expect(avatar.lightDigest, id).not.toBe(fallback.lightDigest)
      descriptors.set(id, avatar)
    }
    expect(descriptors.get('qoder-global')).toEqual(descriptors.get('qoder'))
    expect(descriptors.get('codex')).toMatchObject({ darkDigest: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(descriptors.get('snow')).not.toHaveProperty('darkDigest')

    const checked = new Set<string>()
    for (const [id, { lightDigest, darkDigest }] of [...descriptors, ['terminal', fallback]] as const) {
      if (darkDigest) expect(darkDigest, id).not.toBe(lightDigest)
      for (const digest of [lightDigest, darkDigest]) {
        if (!digest || checked.has(digest)) continue
        checked.add(digest)
        const image = await readRemoteAgentAvatar(digest)
        expect(image, id).toMatchObject({ digest, mediaType: 'image/webp' })
        const bytes = Buffer.from(image!.dataBase64, 'base64')
        expect(bytes.length, id).toBe(image!.byteLength)
        expect(bytes.length, id).toBeLessThanOrEqual(45_000)
        expect(sha256(bytes), id).toBe(digest)
        expect(await sharp(bytes).metadata(), id).toMatchObject({ format: 'webp', width: 96, height: 96 })
        const center = await sharp(bytes)
          .extract({ left: 16, top: 16, width: 64, height: 64 })
          .ensureAlpha()
          .raw()
          .toBuffer()
        expect(
          center.some((channel, index) => channel !== center[index % 4]),
          id
        ).toBe(true)
      }
    }
  })

  it('loads packaged bytes and ignores unlisted WebPs in the asset directory', async () => {
    const assetDir = await mkdtemp(join(tmpdir(), 'remote-agent-avatars-'))
    const bytes = await sharp({ create: { width: 96, height: 96, channels: 3, background: '#00ff00' } })
      .webp()
      .toBuffer()
    const orphan = await sharp({ create: { width: 96, height: 96, channels: 3, background: '#ff0000' } })
      .webp()
      .toBuffer()
    const avatar = { mediaType: 'image/webp', lightDigest: sha256(bytes) }
    const orphanDigest = sha256(orphan)

    try {
      await Promise.all([
        writeFile(join(assetDir, 'manifest.json'), JSON.stringify({ fallback: avatar, presets: { codex: avatar } })),
        writeFile(join(assetDir, `${avatar.lightDigest}.webp`), bytes),
        writeFile(join(assetDir, `${orphanDigest}.webp`), orphan)
      ])
      vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
        if (key !== 'feature.agents.remote_avatar_assets') throw new Error(`Unexpected asset path lookup: ${key}`)
        return join(assetDir, filename ?? '')
      })
      const { readRemoteAgentAvatar, resolveRemoteAgentAvatar } = await import('../localAgentAvatars')
      expect(await resolveRemoteAgentAvatar({ type: 'local', localRuntime: { presetId: 'codex' } })).toEqual(avatar)
      expect(await readRemoteAgentAvatar(avatar.lightDigest)).toEqual({
        digest: avatar.lightDigest,
        mediaType: 'image/webp',
        dataBase64: bytes.toString('base64'),
        byteLength: bytes.length
      })
      expect(await readRemoteAgentAvatar(orphanDigest)).toBeUndefined()
      expect(await readRemoteAgentAvatar('../manifest.json')).toBeUndefined()
    } finally {
      await rm(assetDir, { recursive: true, force: true })
    }
  })
})
