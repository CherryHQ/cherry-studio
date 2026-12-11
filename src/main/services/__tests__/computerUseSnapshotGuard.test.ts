import { describe, expect, it } from 'vitest'

import type { Snapshot } from '@cherrystudio/computer-use'

import { assertUsableSnapshot, hasUsableScreenshot, isHiddenHelperSnapshot } from '../computerUseSnapshotGuard'

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    id: 'snapshot',
    appSessionId: 'app-1',
    app: { id: 'explorer', name: 'Explorer' },
    window: { id: 'window', title: 'Documents' },
    inputChannel: { kind: 'accessibility' },
    tree: { status: 'available', elements: [], truncated: [] },
    screenshot: { status: 'unavailable', reason: { code: 'CAPTURE_NOT_REQUESTED', message: 'not requested' } },
    ...overrides
  }
}

function tinyImage(width = 1, height = 1) {
  return {
    status: 'available' as const,
    image: { mimeType: 'image/png' as const, width, height, data: new Uint8Array([1]) }
  }
}

describe('computerUseSnapshotGuard', () => {
  it('accepts a normal titled window without a screenshot', () => {
    expect(isHiddenHelperSnapshot(snapshot())).toBe(false)
    expect(() => assertUsableSnapshot(snapshot())).not.toThrow()
  })

  it('detects the #26501 Explorer helper (untitled 1x1 pane + 1x1 screenshot)', () => {
    const helper = snapshot({
      window: { id: 'window', title: '' },
      tree: {
        status: 'available',
        elements: [
          {
            id: '0',
            role: 'Pane',
            name: '',
            actions: [],
            secondaryActions: [],
            bounds: { x: 0, y: 0, width: 1, height: 1 }
          }
        ],
        truncated: []
      },
      screenshot: tinyImage()
    })
    expect(isHiddenHelperSnapshot(helper)).toBe(true)
    try {
      assertUsableSnapshot(helper)
      expect.unreachable()
    } catch (error: any) {
      expect(error.code).toBe('TARGET_UNAVAILABLE')
      expect(error.effect).toBe('none')
      expect(String(error.message)).toContain('hidden helper window')
    }
  })

  it('detects the helper on AX-only observations without a screenshot', () => {
    const helper = snapshot({
      window: { id: 'window', title: '  ' },
      tree: {
        status: 'available',
        elements: [
          {
            id: '0',
            role: 'Pane',
            name: '',
            actions: [],
            secondaryActions: [],
            bounds: { x: 0, y: 0, width: 1, height: 1 }
          }
        ],
        truncated: []
      }
    })
    expect(isHiddenHelperSnapshot(helper)).toBe(true)
  })

  it('keeps AX access for a titled window with a rich tree when the capture comes back 1x1', () => {
    const artifact = snapshot({
      window: { id: 'window', title: 'Documents' },
      tree: {
        status: 'available',
        elements: [
          { id: '0', role: 'List', name: 'Files', actions: [], secondaryActions: [] },
          { id: '1', role: 'ListItem', name: 'a.txt', actions: ['click'], secondaryActions: [] }
        ],
        truncated: []
      },
      screenshot: tinyImage()
    })
    expect(isHiddenHelperSnapshot(artifact)).toBe(false)
    expect(hasUsableScreenshot(artifact)).toBe(false)
  })

  it('does not flag a titled single-node window with a usable screenshot', () => {
    const normal = snapshot({
      tree: {
        status: 'available',
        elements: [{ id: '0', role: 'Pane', name: '', actions: [], secondaryActions: [] }],
        truncated: []
      },
      screenshot: {
        status: 'available',
        image: { mimeType: 'image/png', width: 800, height: 600, data: new Uint8Array([1]) }
      }
    })
    expect(isHiddenHelperSnapshot(normal)).toBe(false)
    expect(hasUsableScreenshot(normal)).toBe(true)
  })
})
