import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { type AgentAvatar, agentAvatarSchema } from '@cherrystudio/remote-protocol/agent'
import { LOCAL_AGENT_PRESETS } from '@shared/ai/localAgent'

vi.mock('node:fs/promises', { spy: true })

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function glyphPixels(digest: string) {
  const { readRemoteAgentAvatar } = await import('../localAgentAvatars')
  const image = await readRemoteAgentAvatar(digest)
  expect(image).toBeDefined()
  const { data, info } = await sharp(Buffer.from(image!.dataBase64, 'base64'))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  let left = info.width
  let right = -1
  let top = info.height
  let bottom = -1
  let brightPixels = 0
  let darkPixels = 0
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const offset = (y * info.width + x) * info.channels
      // The circular backplate is translucent in both themes.
      if (data[offset + 3] < 200) continue
      left = Math.min(left, x)
      right = Math.max(right, x)
      top = Math.min(top, y)
      bottom = Math.max(bottom, y)
      const luminance = 0.2126 * data[offset] + 0.7152 * data[offset + 1] + 0.0722 * data[offset + 2]
      if (luminance > 180) brightPixels++
      if (luminance < 60) darkPixels++
    }
  }
  return { width: right - left + 1, height: bottom - top + 1, brightPixels, darkPixels }
}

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
    expect(
      await resolveRemoteAgentAvatar({
        type: 'local',
        localRuntime: { presetId: 'codex' },
        configuration: { local_profile: true }
      })
    ).toBeUndefined()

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

  it.each([
    { presetId: 'claude', height: 44 },
    { presetId: 'qwen', height: 69 },
    { presetId: 'copilot', height: 55 }
  ])('uses desktop glyph framing for $presetId', async ({ presetId, height }) => {
    const { resolveRemoteAgentAvatar } = await import('../localAgentAvatars')
    const avatar = agentAvatarSchema.parse(
      await resolveRemoteAgentAvatar({ type: 'local', localRuntime: { presetId } })
    )
    const pixels = await glyphPixels(avatar.lightDigest)
    expect(pixels.width).toBeGreaterThanOrEqual(65)
    expect(pixels.width).toBeLessThanOrEqual(71)
    expect(Math.abs(pixels.height - height)).toBeLessThanOrEqual(3)
  })

  it('uses a light Copilot glyph in dark mode and a dark glyph in light mode', async () => {
    const { resolveRemoteAgentAvatar } = await import('../localAgentAvatars')
    const avatar = agentAvatarSchema.parse(
      await resolveRemoteAgentAvatar({ type: 'local', localRuntime: { presetId: 'copilot' } })
    )
    expect(avatar.darkDigest).toBeDefined()
    const [light, dark] = await Promise.all([glyphPixels(avatar.lightDigest), glyphPixels(avatar.darkDigest!)])
    expect(light.darkPixels).toBeGreaterThan(100)
    expect(light.brightPixels).toBe(0)
    expect(dark.brightPixels).toBeGreaterThan(100)
    expect(dark.darkPixels).toBe(0)
  })

  it('resolves descriptors before reading packaged WebPs and isolates missing or corrupt bytes', async () => {
    const bytes = await sharp({ create: { width: 96, height: 96, channels: 3, background: '#00ff00' } })
      .webp()
      .toBuffer()
    const repairedBytes = await sharp({ create: { width: 96, height: 96, channels: 3, background: '#ff0000' } })
      .webp()
      .toBuffer()
    const avatar = { mediaType: 'image/webp', lightDigest: sha256(bytes) }
    const unavailable = { mediaType: 'image/webp', lightDigest: sha256(repairedBytes), darkDigest: '0'.repeat(64) }
    const assetDir = await mkdtemp(join(tmpdir(), 'remote-agent-avatars-'))
    const unavailablePath = join(assetDir, `${unavailable.lightDigest}.webp`)
    const healthyPath = join(assetDir, `${avatar.lightDigest}.webp`)
    const unlistedDigest = sha256(Buffer.from('unlisted'))

    try {
      await Promise.all([
        writeFile(
          join(assetDir, 'manifest.json'),
          JSON.stringify({ fallback: avatar, presets: { codex: unavailable } })
        ),
        writeFile(healthyPath, bytes),
        writeFile(unavailablePath, bytes),
        writeFile(join(assetDir, `${unlistedDigest}.webp`), 'unlisted')
      ])
      vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
        if (key !== 'feature.agents.remote_avatar_assets') throw new Error(`Unexpected asset path lookup: ${key}`)
        return join(assetDir, filename ?? '')
      })
      const { readRemoteAgentAvatar, resolveRemoteAgentAvatar } = await import('../localAgentAvatars')
      vi.mocked(readFile).mockClear()
      expect(await resolveRemoteAgentAvatar({ type: 'local', localRuntime: { presetId: 'codex' } })).toEqual(
        unavailable
      )
      expect(await resolveRemoteAgentAvatar({ type: 'local' })).toEqual(avatar)
      expect(vi.mocked(readFile).mock.calls.map(([file]) => file)).toEqual([join(assetDir, 'manifest.json')])
      expect(await readRemoteAgentAvatar(unavailable.lightDigest)).toBeUndefined()
      expect(await readRemoteAgentAvatar(unavailable.darkDigest)).toBeUndefined()
      const expected = {
        digest: avatar.lightDigest,
        mediaType: 'image/webp',
        dataBase64: bytes.toString('base64'),
        byteLength: bytes.length
      }
      expect(await readRemoteAgentAvatar(avatar.lightDigest)).toEqual(expected)
      await rm(healthyPath)
      expect(await readRemoteAgentAvatar(avatar.lightDigest)).toEqual(expected)
      await writeFile(unavailablePath, repairedBytes)
      expect(await readRemoteAgentAvatar(unavailable.lightDigest)).toMatchObject({
        digest: unavailable.lightDigest,
        dataBase64: repairedBytes.toString('base64')
      })
      vi.mocked(readFile).mockClear()
      expect(await readRemoteAgentAvatar(unlistedDigest)).toBeUndefined()
      expect(await readRemoteAgentAvatar('../manifest.json')).toBeUndefined()
      expect(readFile).not.toHaveBeenCalled()
    } finally {
      await rm(assetDir, { recursive: true, force: true })
    }
  })
})
