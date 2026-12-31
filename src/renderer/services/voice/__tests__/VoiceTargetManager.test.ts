import { describe, expect, it, vi } from 'vitest'

import { VoiceTargetManager } from '../VoiceTargetManager'

function owner(closed = false): Window {
  return { closed } as Window
}

describe('VoiceTargetManager exact binding', () => {
  it('publishes stable target availability across focus, rebind and stale cleanup', () => {
    const manager = new VoiceTargetManager()
    const snapshots: unknown[] = []
    const unsubscribe = manager.subscribe(() => snapshots.push(manager.getSnapshot()))
    const registration = {
      targetId: 'editor',
      owner: owner(),
      sourceEntityId: 'document',
      captureReplaceRange: () => ({ from: 0, to: 0 }),
      replaceRange: () => true
    }
    const oldCleanup = manager.bind(registration)
    manager.markCurrent('editor')
    const first = manager.getSnapshot()
    expect(first?.targetId).toBe('editor')
    manager.markCurrent('editor')
    expect(manager.getSnapshot()).toBe(first)
    const cleanup = manager.bind(registration)
    expect(manager.getSnapshot()).toBeNull()
    manager.markCurrent('editor')
    const second = manager.getSnapshot()
    expect(second?.bindingToken).not.toBe(first?.bindingToken)
    oldCleanup()
    expect(manager.getSnapshot()).toBe(second)
    cleanup()
    expect(snapshots).toEqual([first, null, second, null])
    unsubscribe()
  })

  it('inserts a completion into the original target at its live selection', () => {
    const manager = new VoiceTargetManager()
    const targetOwner = owner()
    let liveRange = { from: 3, to: 8 }
    const replaceRange = vi.fn(() => true)
    manager.bind({
      targetId: 'composer',
      owner: targetOwner,
      sourceEntityId: 'topic-a',
      captureReplaceRange: () => liveRange,
      replaceRange
    })
    manager.markCurrent('composer')
    const binding = manager.captureCurrent()
    liveRange = { from: 20, to: 20 }

    expect(manager.insert(binding!, 'hello')).toBe('inserted')
    expect(replaceRange).toHaveBeenCalledWith({ from: 20, to: 20 }, 'hello')
  })

  it('rejects a captured completion after the same target is rebound to another entity', () => {
    const manager = new VoiceTargetManager()
    const firstInsert = vi.fn(() => true)
    const secondInsert = vi.fn(() => true)
    manager.bind({
      targetId: 'composer',
      owner: owner(),
      sourceEntityId: 'topic-a',
      captureReplaceRange: () => ({ from: 1, to: 1 }),
      replaceRange: firstInsert
    })
    manager.markCurrent('composer')
    const stale = manager.captureCurrent()
    manager.bind({
      targetId: 'composer',
      owner: owner(),
      sourceEntityId: 'topic-b',
      captureReplaceRange: () => ({ from: 5, to: 5 }),
      replaceRange: secondInsert
    })

    expect(manager.insert(stale!, 'late transcript')).toBe('unavailable')
    expect(firstInsert).not.toHaveBeenCalled()
    expect(secondInsert).not.toHaveBeenCalled()
  })

  it('rejects completion after unmount and keeps a replacement safe from stale cleanup', () => {
    const manager = new VoiceTargetManager()
    const firstCleanup = manager.bind({
      targetId: 'composer',
      owner: owner(),
      sourceEntityId: 'topic-a',
      captureReplaceRange: () => ({ from: 0, to: 0 }),
      replaceRange: () => true
    })
    manager.markCurrent('composer')
    const stale = manager.captureCurrent()
    const secondCleanup = manager.bind({
      targetId: 'composer',
      owner: owner(),
      sourceEntityId: 'topic-b',
      captureReplaceRange: () => ({ from: 0, to: 0 }),
      replaceRange: () => true
    })

    firstCleanup()
    expect(manager.markCurrent('composer')).toBe(true)
    secondCleanup()
    expect(manager.insert(stale!, 'late transcript')).toBe('unavailable')
    expect(manager.markCurrent('composer')).toBe(false)
    expect('unbind' in manager).toBe(false)
  })

  it('rejects a completion when its owner window is closed', () => {
    const manager = new VoiceTargetManager()
    const targetOwner = owner()
    const replaceRange = vi.fn(() => true)
    manager.bind({
      targetId: 'composer',
      owner: targetOwner,
      sourceEntityId: 'topic-a',
      captureReplaceRange: () => ({ from: 2, to: 2 }),
      replaceRange
    })
    manager.markCurrent('composer')
    const binding = manager.captureCurrent()
    Object.defineProperty(targetOwner, 'closed', { value: true })

    expect(manager.insert(binding!, 'late transcript')).toBe('unavailable')
    expect(replaceRange).not.toHaveBeenCalled()
  })

  it('uses a live range only for explicit user recovery on a marked current target', () => {
    const manager = new VoiceTargetManager()
    let range = { from: 1, to: 2 }
    const replaceRange = vi.fn(() => true)
    manager.bind({
      targetId: 'composer',
      owner: owner(),
      sourceEntityId: 'topic-a',
      captureReplaceRange: () => range,
      replaceRange
    })

    expect(manager.insertIntoCurrent('ignored', 'user_recovery')).toBe('unavailable')
    expect(replaceRange).not.toHaveBeenCalled()

    manager.markCurrent('composer')
    range = { from: 9, to: 11 }
    expect(manager.insertIntoCurrent('now', 'user_recovery')).toBe('inserted')
    expect(replaceRange).toHaveBeenCalledWith({ from: 9, to: 11 }, 'now')
  })

  it('treats an invalid or rejected range as unavailable', () => {
    const manager = new VoiceTargetManager()
    const replaceRange = vi.fn(() => false)
    manager.bind({
      targetId: 'composer',
      owner: owner(),
      sourceEntityId: 'topic-a',
      captureReplaceRange: () => ({ from: 4, to: 2 }),
      replaceRange
    })
    manager.markCurrent('composer')

    expect(manager.captureCurrent()).toBeNull()
    expect(manager.insertIntoCurrent('text', 'user_recovery')).toBe('unavailable')
    expect(replaceRange).not.toHaveBeenCalled()
  })

  it('shows a transcript preview only on the binding that started dictation', () => {
    const manager = new VoiceTargetManager()
    const targetOwner = owner()
    const setPreview = vi.fn(() => true)
    const registration = {
      targetId: 'composer',
      owner: targetOwner,
      sourceEntityId: 'topic-a',
      captureReplaceRange: () => ({ from: 0, to: 0 }),
      replaceRange: () => true,
      setPreview
    }
    manager.bind(registration)
    manager.markCurrent('composer')
    const binding = manager.captureCurrent()!

    expect(manager.preview(binding, { text: '你好', provisionalStart: 1 })).toBe('shown')
    expect(setPreview).toHaveBeenLastCalledWith({ text: '你好', provisionalStart: 1 })

    const reboundPreview = vi.fn(() => true)
    manager.bind({ ...registration, sourceEntityId: 'topic-b', setPreview: reboundPreview })
    expect(setPreview).toHaveBeenLastCalledWith(null)

    expect(manager.preview(binding, { text: '你好世界', provisionalStart: 2 })).toBe('unavailable')
    expect(reboundPreview).not.toHaveBeenCalled()
  })

  it('clears a shown preview when its target unmounts', () => {
    const manager = new VoiceTargetManager()
    const setPreview = vi.fn(() => true)
    const cleanup = manager.bind({
      targetId: 'composer',
      owner: owner(),
      sourceEntityId: 'topic-a',
      captureReplaceRange: () => ({ from: 0, to: 0 }),
      replaceRange: () => true,
      setPreview
    })

    cleanup()

    expect(setPreview).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('reports a preview as unavailable when the target cannot or will not display it', () => {
    const manager = new VoiceTargetManager()
    const plain = {
      targetId: 'textarea',
      owner: owner(),
      sourceEntityId: 'translate',
      captureReplaceRange: () => ({ from: 0, to: 0 }),
      replaceRange: () => true
    }
    manager.bind(plain)
    manager.markCurrent('textarea')
    expect(manager.preview(manager.captureCurrent()!, { text: 'hi', provisionalStart: 0 })).toBe('unavailable')

    manager.bind({ ...plain, setPreview: () => false })
    manager.markCurrent('textarea')
    expect(manager.preview(manager.captureCurrent()!, { text: 'hi', provisionalStart: 0 })).toBe('unavailable')

    manager.bind({
      ...plain,
      setPreview: () => {
        throw new Error('editor destroyed')
      }
    })
    manager.markCurrent('textarea')
    expect(manager.preview(manager.captureCurrent()!, { text: 'hi', provisionalStart: 0 })).toBe('unavailable')
  })
})
