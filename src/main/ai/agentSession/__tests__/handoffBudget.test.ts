import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import type { ThreadContextUsage } from '@cherrystudio/agent-runtime'
import type { CherryMessagePart } from '@shared/data/types/message'

import {
  DEFAULT_FILE_FALLBACK_TOKENS,
  DEFAULT_HANDOFF_MAX_TOKENS,
  DEFAULT_IMAGE_FALLBACK_TOKENS,
  MIN_DELTA_FLOOR_TOKENS,
  MIN_USEFUL_DELTA_TOKENS,
  estimateCurrentTurnInputTokens,
  estimateCurrentTurnInputTokensBpe,
  estimateFilePartTokens,
  estimateImageTokensFromBytes,
  evaluateHandoffBudget,
  readImageDimensionsFromBytes,
  resolveRuntimeStaticOverhead
} from '../handoffBudget'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makePngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  return bytes
}

function makeJpegHeader(width: number, height: number): Uint8Array {
  // SOI + APP0 (length 4) + SOF0 (length 11: precision + height + width + components)
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x04,
    0x00,
    0x00,
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03,
    0x01,
    0x11,
    0x00
  ])
}

function makeGifHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(10)
  bytes.set(Buffer.from('GIF89a', 'ascii'), 0)
  const view = new DataView(bytes.buffer)
  view.setUint16(6, width, true)
  view.setUint16(8, height, true)
  return bytes
}

function makeWebpVp8xHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30)
  bytes.set(Buffer.from('RIFF', 'ascii'), 0)
  bytes.set(Buffer.from('WEBP', 'ascii'), 8)
  bytes.set(Buffer.from('VP8X', 'ascii'), 12)
  const wMinus1 = width - 1
  const hMinus1 = height - 1
  bytes[24] = wMinus1 & 0xff
  bytes[25] = (wMinus1 >> 8) & 0xff
  bytes[26] = (wMinus1 >> 16) & 0xff
  bytes[27] = hMinus1 & 0xff
  bytes[28] = (hMinus1 >> 8) & 0xff
  bytes[29] = (hMinus1 >> 16) & 0xff
  return bytes
}

describe('handoffBudget', () => {
  it('parses PNG, JPEG, GIF, and WebP header dimensions and falls back safely on unknown bytes', () => {
    expect(readImageDimensionsFromBytes(makePngHeader(1200, 800))).toEqual({ width: 1200, height: 800 })
    expect(readImageDimensionsFromBytes(makeJpegHeader(640, 480))).toEqual({ width: 640, height: 480 })
    expect(readImageDimensionsFromBytes(makeGifHeader(320, 200))).toEqual({ width: 320, height: 200 })
    expect(readImageDimensionsFromBytes(makeWebpVp8xHeader(1920, 1080))).toEqual({ width: 1920, height: 1080 })
    expect(readImageDimensionsFromBytes(new Uint8Array([1, 2, 3, 4]))).toBeUndefined()

    // 640x480 => ceil(307200 / 750) = 410 tokens; unknown falls back to DEFAULT_IMAGE_FALLBACK_TOKENS.
    expect(estimateImageTokensFromBytes(makeJpegHeader(640, 480))).toBe(410)
    expect(estimateImageTokensFromBytes(new Uint8Array([0, 1, 2, 3]))).toBe(DEFAULT_IMAGE_FALLBACK_TOKENS)
  })

  it('estimates current-turn text, image dimensions, and path-manifest non-image file attachments', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'handoff-budget-'))
    tempDirs.push(dir)
    const pngPath = join(dir, 'diagram.png')
    writeFileSync(pngPath, makePngHeader(1000, 750))
    const logPath = join(dir, 'error.log')
    writeFileSync(logPath, 'error line\n'.repeat(4_500))
    const dumpPath = join(dir, 'trace.json')
    writeFileSync(dumpPath, '{"entry":"value"}\n'.repeat(3_000))

    expect(estimateFilePartTokens({ url: pathToFileURL(pngPath).href, mediaType: 'image/png' })).toBe(1000)
    expect(
      estimateFilePartTokens({
        url: `data:image/png;base64,${Buffer.from(makePngHeader(640, 480)).toString('base64')}`,
        mediaType: 'image/png'
      })
    ).toBe(410)

    // Non-image file:// attachments are forwarded as filename + path manifests, never raw bytes.
    const logTokens = estimateFilePartTokens({
      url: pathToFileURL(logPath).href,
      mediaType: 'text/plain',
      filename: 'error.log'
    })
    expect(logTokens).toBeGreaterThan(24)
    expect(logTokens).toBeLessThan(120)

    // Inline data: non-image attachments fall back to DEFAULT_FILE_FALLBACK_TOKENS.
    expect(
      estimateFilePartTokens({ url: 'data:application/pdf;base64,JVBERi0xLjQ=', mediaType: 'application/pdf' })
    ).toBe(DEFAULT_FILE_FALLBACK_TOKENS)

    // Two 48KB+ workspace text files stay well under 250 tokens total instead of inflating to 32K.
    const twoWorkspaceFilesTokens = estimateCurrentTurnInputTokens([
      { type: 'text', text: 'Compare these two logs.' },
      { type: 'file', url: pathToFileURL(logPath).href, mediaType: 'text/plain', filename: 'error.log' },
      { type: 'file', url: pathToFileURL(dumpPath).href, mediaType: 'application/json', filename: 'trace.json' }
    ])
    expect(twoWorkspaceFilesTokens).toBeLessThan(250)

    const parts: CherryMessagePart[] = [
      { type: 'text', text: 'Explain the failure in this diagram and log.' },
      { type: 'file', url: pathToFileURL(pngPath).href, mediaType: 'image/png', filename: 'diagram.png' }
    ]
    const syncEstimate = estimateCurrentTurnInputTokens(parts, {
      countText: () => 50,
      systemReminder: true
    })
    expect(syncEstimate).toBe(50 + 1000 + 256)

    const bpeEstimate = await estimateCurrentTurnInputTokensBpe(parts)
    expect(bpeEstimate).toBeGreaterThan(1000)
    expect(bpeEstimate).toBeLessThan(1100)
  })

  it('resolves runtime static overhead across L1 live categories, L2 observed/baseline, and L3 fallback', () => {
    const usage: ThreadContextUsage = {
      model: 'claude-sonnet',
      revision: 'rev-1',
      contextWindow: 200_000,
      used: { tokens: 45_000, precision: 'estimated' },
      basis: 'current-context',
      breakdown: {
        coverage: 'complete',
        categories: [
          { id: 'system_prompt', key: 'system-prompt', occupancy: 'included', tokens: 6_000, precision: 'estimated' },
          { id: 'system_tools', key: 'system-tools', occupancy: 'included', tokens: 9_000, precision: 'estimated' },
          { id: 'mcp_tools', key: 'mcp-tools', occupancy: 'included', tokens: 3_500, precision: 'estimated' },
          {
            id: 'mcp_tools_deferred',
            key: 'mcp-tools',
            occupancy: 'deferred',
            tokens: 25_000,
            precision: 'estimated'
          },
          { id: 'messages', key: 'messages', occupancy: 'included', tokens: 26_500, precision: 'estimated' }
        ]
      }
    }

    // L1 sums only included non-message categories (excludes deferred tools and messages).
    expect(
      resolveRuntimeStaticOverhead({
        runtimeKind: 'claude-code',
        contextUsage: usage,
        effectiveWindow: 200_000,
        observedOverheadTokens: 12_000
      })
    ).toEqual({ tokens: 18_500, source: 'live-usage' })

    // L2a prefers observed overhead when live breakdown is unavailable.
    expect(
      resolveRuntimeStaticOverhead({
        runtimeKind: 'local',
        effectiveWindow: 200_000,
        observedOverheadTokens: 11_200,
        configOverheadTokens: 2_000
      })
    ).toEqual({ tokens: 11_200, source: 'observed' })

    // L2b adds config BPE on top of per-runtime baseline.
    expect(
      resolveRuntimeStaticOverhead({
        runtimeKind: 'claude-code',
        effectiveWindow: 200_000,
        configOverheadTokens: 2_500
      })
    ).toEqual({ tokens: 18_500, source: 'config-plus-baseline' })

    // L3 falls back safely for unknown runtimes.
    expect(resolveRuntimeStaticOverhead({ effectiveWindow: 20_000 })).toEqual({
      tokens: 2_000,
      source: 'fallback'
    })
  })

  it('uses ThreadContextUsage.free directly in delta mode without double-subtracting static overhead', () => {
    const usage: ThreadContextUsage = {
      model: 'claude-sonnet',
      revision: 'rev-2',
      contextWindow: 200_000,
      used: { tokens: 120_000, precision: 'estimated' },
      reserved: { tokens: 33_000, precision: 'estimated' },
      outputReservation: { tokens: 16_000, precision: 'reported' },
      free: { tokens: 31_000, precision: 'estimated' },
      basis: 'current-context',
      breakdown: {
        coverage: 'complete',
        categories: [
          { id: 'system_tools', key: 'system-tools', occupancy: 'included', tokens: 20_000, precision: 'estimated' },
          { id: 'messages', key: 'messages', occupancy: 'included', tokens: 100_000, precision: 'estimated' }
        ]
      }
    }

    // free=31,000 - currentTurn=1,000 - stepReserve=8,000 => deltaHeadroom=22,000 (static overhead NOT subtracted again).
    const decision = evaluateHandoffBudget({
      mode: 'delta',
      modelContextWindow: 200_000,
      runtimeKind: 'claude-code',
      contextUsage: usage,
      currentTurnInputTokens: 1_000
    })
    expect(decision.mode).toBe('fit-delta')
    expect(decision.deltaHeadroom).toBe(22_000)
    expect(decision.tokenBudget).toBe(11_000)
  })

  it('signals rollover-fresh when delta headroom falls below MIN_USEFUL_DELTA_TOKENS and fresh has more room', () => {
    const decision = evaluateHandoffBudget({
      mode: 'delta',
      modelContextWindow: 64_000,
      runtimeKind: 'pi-durable',
      contextUsage: {
        model: 'gpt-5',
        revision: 'rev-full',
        contextWindow: 64_000,
        used: { tokens: 49_500, precision: 'estimated' },
        basis: 'current-context'
      },
      currentTurnInputTokens: 500
    })

    expect(decision.deltaHeadroom).toBeLessThan(MIN_USEFUL_DELTA_TOKENS)
    expect(decision.mode).toBe('rollover-fresh')
    expect(decision.freshHeadroom!).toBeGreaterThan(decision.deltaHeadroom!)
    expect(decision.tokenBudget).toBe(DEFAULT_HANDOFF_MAX_TOKENS)
    if (decision.mode === 'rollover-fresh') {
      expect(decision.existingThreadBudget).toBe(MIN_DELTA_FLOOR_TOKENS)
    }
  })

  it('keeps MIN_DELTA_FLOOR_TOKENS instead of dropping delta to zero when both delta and fresh headroom reach zero', () => {
    const decision = evaluateHandoffBudget({
      mode: 'delta',
      modelContextWindow: 32_000,
      runtimeKind: 'pi-durable',
      contextUsage: {
        model: 'small-32k',
        revision: 'rev-oversized-prompt',
        contextWindow: 32_000,
        used: { tokens: 18_000, precision: 'estimated' },
        basis: 'current-context'
      },
      currentTurnInputTokens: 30_000
    })

    expect(decision.deltaHeadroom).toBe(0)
    expect(decision.freshHeadroom).toBe(0)
    expect(decision.mode).toBe('fit-delta')
    expect(decision.tokenBudget).toBe(MIN_DELTA_FLOOR_TOKENS)
  })

  it('shrinks fresh handoff budget proportionally when runtime static overhead and current-turn inputs are large', () => {
    const smallPrompt = evaluateHandoffBudget({
      mode: 'fresh',
      modelContextWindow: 32_000,
      runtimeKind: 'claude-code',
      currentTurnInputTokens: 500
    })
    const largePrompt = evaluateHandoffBudget({
      mode: 'fresh',
      modelContextWindow: 32_000,
      runtimeKind: 'claude-code',
      currentTurnInputTokens: 3_000
    })

    expect(smallPrompt.mode).toBe('fresh')
    expect(largePrompt.mode).toBe('fresh')
    expect(largePrompt.freshHeadroom!).toBe(smallPrompt.freshHeadroom! - 2_500)
    expect(largePrompt.tokenBudget).toBeLessThan(smallPrompt.tokenBudget)

    // Even when a huge first prompt exhausts estimated freshHeadroom, fresh mode preserves the
    // 512-token floor so a pending context is never silently settled as delivered with zero history.
    const hugePrompt = evaluateHandoffBudget({
      mode: 'fresh',
      modelContextWindow: 32_000,
      runtimeKind: 'pi-durable',
      currentTurnInputTokens: 25_000
    })
    expect(hugePrompt.mode).toBe('fresh')
    expect(hugePrompt.freshHeadroom).toBe(0)
    expect(hugePrompt.tokenBudget).toBe(MIN_DELTA_FLOOR_TOKENS)
  })

  it('deducts static overhead once and applies half-headroom bound on unknown-usage delta fallback', () => {
    // 8,192 window, pi-durable fallback overhead (2,400), workReserve = min(3,686, max(1,024, 4,096 + 1,228)) = 3,686,
    // currentTurnInputTokens = 100 => unknownDeltaHeadroom = 8,192 - 2,400 - 100 - 3,686 = 2,006,
    // half-headroom = floor(2,006 * 0.5) = 1,003 (strictly below windowCap = 2,048).
    const decision = evaluateHandoffBudget({
      mode: 'delta',
      modelContextWindow: 8_192,
      runtimeKind: 'pi-durable',
      currentTurnInputTokens: 100
    })

    expect(decision.mode).toBe('fit-delta')
    expect(decision.deltaHeadroom).toBe(decision.freshHeadroom)
    expect(decision.deltaHeadroom).toBeGreaterThan(1_024)
    expect(decision.tokenBudget).toBe(Math.max(MIN_DELTA_FLOOR_TOKENS, Math.floor(decision.deltaHeadroom! * 0.5)))
    expect(decision.tokenBudget).toBeLessThan(Math.floor(8_192 * 0.25))
  })
})
