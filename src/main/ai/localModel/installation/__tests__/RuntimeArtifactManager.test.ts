import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as RuntimeStorageModule from '../../acquisition/runtimeStorage'
import type * as TarballArtifactModule from '../../acquisition/tarballArtifact'

let installDir: string
const { installRuntimeArchive, removeArtifact, restoreRuntimeFiles } = vi.hoisted(() => ({
  installRuntimeArchive: vi.fn(),
  removeArtifact: vi.fn(),
  restoreRuntimeFiles: vi.fn(async (_artifact: { id: string }) => false)
}))

vi.mock('../../acquisition/tarballArtifact', async (importOriginal) => ({
  ...(await importOriginal<typeof TarballArtifactModule>()),
  installRuntimeArchive
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  result.application.getPath.mockImplementation((_key: string, filename = '') =>
    path.join(installDir, 'runtime', filename)
  )
  return result
})

vi.mock('../../acquisition/runtimeStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof RuntimeStorageModule>()),
  removeArtifact,
  restoreRuntimeFiles
}))

const { runtimeArtifactManager } = await import('../RuntimeArtifactManager')
const REGISTRY_ORDER = ['npmjs', 'npmmirror'] as const

function ensureArtifact(signal: AbortSignal): Promise<void> {
  return runtimeArtifactManager.ensure(
    runtimeArtifactManager.plan(['onnxruntime-node'], undefined)[0],
    signal,
    undefined,
    REGISTRY_ORDER
  )
}

function writeBundleFile(relPath: string, size: number): void {
  const target = path.join(installDir, relPath)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, Buffer.alloc(size))
}

beforeEach(() => {
  vi.clearAllMocks()
  installRuntimeArchive.mockReset().mockResolvedValue(undefined)
  removeArtifact.mockReset().mockResolvedValue(undefined)
  restoreRuntimeFiles.mockReset().mockResolvedValue(false)
  installDir = mkdtempSync(path.join(tmpdir(), 'runtime-artifact-test-'))
})

afterEach(() => rmSync(installDir, { recursive: true, force: true }))

describe('runtime staging', () => {
  it('keeps validated artifact .part files during startup sweep while deleting extract and .tmp leftovers', async () => {
    const { getSharedArtifact } = await import('../../acquisition/runtimeArtifacts')
    const platform = getSharedArtifact('onnxruntime-node').platforms[`${process.platform}-${process.arch}`]
    if (!platform) return
    const chunkBytes = 8 * 1024 * 1024
    const total = chunkBytes + 1024
    writeBundleFile('runtime/.tmp/onnxruntime-node.tgz.part', total)
    writeFileSync(
      path.join(installDir, 'runtime', '.tmp', 'onnxruntime-node.tgz.part.json'),
      JSON.stringify({ sha256: platform.tarballSha256, total, chunkBytes, completed: [0] })
    )
    writeBundleFile('runtime/.tmp/extract/stale.txt', 5)
    writeBundleFile('runtime/.tmp/onnxruntime-node.tgz.tmp-1234', 5)

    await runtimeArtifactManager.sweep('onnxruntime-node')

    expect(existsSync(path.join(installDir, 'runtime', '.tmp', 'onnxruntime-node.tgz.part'))).toBe(true)
    expect(existsSync(path.join(installDir, 'runtime', '.tmp', 'onnxruntime-node.tgz.part.json'))).toBe(true)
    expect(existsSync(path.join(installDir, 'runtime', '.tmp', 'extract'))).toBe(false)
    expect(existsSync(path.join(installDir, 'runtime', '.tmp', 'onnxruntime-node.tgz.tmp-1234'))).toBe(false)
  })

  it('coalesces concurrent shared-runtime staging sweeps and blocks reservations until the sweep settles', async () => {
    const stagingPath = path.join(installDir, 'runtime', '.tmp')
    let releaseStagingRm!: () => void
    let stagingRmCalls = 0
    const originalRm = (await import('node:fs')).promises.rm
    const rmSpy = vi.spyOn((await import('node:fs')).promises, 'rm').mockImplementation(async (target, options) => {
      if (target === stagingPath) {
        stagingRmCalls += 1
        await new Promise<void>((resolve) => {
          releaseStagingRm = resolve
        })
      }
      return originalRm(target, options)
    })

    try {
      const sweepA = runtimeArtifactManager.sweep('onnxruntime-node')
      const sweepB = runtimeArtifactManager.sweep('onnxruntime-node')
      await vi.waitFor(() => expect(stagingRmCalls).toBe(1))

      await expect(runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)).resolves.toBe(false)
      expect(removeArtifact).not.toHaveBeenCalled()
      let reserved = false
      const reservation = runtimeArtifactManager
        .reserve(['onnxruntime-node'], new AbortController().signal)
        .then((release) => {
          reserved = true
          return release
        })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(reserved).toBe(false)
      expect(stagingRmCalls).toBe(1)

      releaseStagingRm()
      await Promise.all([sweepA, sweepB])
      const release = await reservation
      expect(reserved).toBe(true)
      expect(stagingRmCalls).toBe(1)
      release()
    } finally {
      rmSpy.mockRestore()
    }
  })

  it('reports sweep outcome and returns restored IDs from sweepAll', async () => {
    restoreRuntimeFiles.mockImplementation(async (artifact: { id: string }) => artifact.id === 'onnxruntime-node')

    await expect(runtimeArtifactManager.sweep('onnxruntime-node')).resolves.toBe('restored')
    await expect(runtimeArtifactManager.sweep('sherpa-onnx')).resolves.toBe('unchanged')
    await expect(runtimeArtifactManager.sweepAll()).resolves.toEqual(['onnxruntime-node'])
  })

  it('returns busy when sweep is skipped for an active reservation and restores once released', async () => {
    restoreRuntimeFiles.mockResolvedValue(true)
    const release = await runtimeArtifactManager.reserve(['onnxruntime-node'], new AbortController().signal)
    try {
      await expect(runtimeArtifactManager.sweep('onnxruntime-node')).resolves.toBe('busy')
      expect(restoreRuntimeFiles).not.toHaveBeenCalled()
    } finally {
      release()
    }
    await expect(runtimeArtifactManager.sweep('onnxruntime-node')).resolves.toBe('restored')
    expect(restoreRuntimeFiles).toHaveBeenCalledOnce()
  })

  it('preserves a restored receipt result when staging cleanup fails', async () => {
    restoreRuntimeFiles.mockImplementation(async (artifact: { id: string }) => artifact.id === 'onnxruntime-node')
    const stagingPath = path.join(installDir, 'runtime', '.tmp')
    const originalRm = (await import('node:fs')).promises.rm
    const rmSpy = vi.spyOn((await import('node:fs')).promises, 'rm').mockImplementation(async (target, options) => {
      if (target === stagingPath) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
      return originalRm(target, options)
    })
    try {
      await expect(runtimeArtifactManager.sweep('onnxruntime-node')).resolves.toBe('restored')
      await expect(runtimeArtifactManager.sweepAll()).resolves.toEqual(['onnxruntime-node'])
    } finally {
      rmSpy.mockRestore()
    }
  })
})
describe('shared artifact installation', () => {
  it('finishes the extra GPU step for a caller joining a CPU-only install', async () => {
    const [cpu] = runtimeArtifactManager.plan(['onnxruntime-node'], undefined)
    const gpu = { ...cpu.steps[0].archive, installSubdir: 'gpu', tarballSha256: 'a'.repeat(64) }
    const extended = { ...cpu, steps: [...cpu.steps, { archive: gpu, required: false }] }
    const signal = new AbortController().signal
    const gate = Promise.withResolvers<void>()
    installRuntimeArchive
      .mockImplementationOnce(async (_item, _signal, report) => {
        await gate.promise
        report(1)
      })
      .mockImplementationOnce(async (_item, _signal, report) => {
        report(0.5)
        report(1)
      })
    const first = runtimeArtifactManager.ensure(cpu, signal, undefined, REGISTRY_ORDER)
    await vi.waitFor(() => expect(installRuntimeArchive).toHaveBeenCalledOnce())
    const progress: number[] = []
    const second = runtimeArtifactManager.ensure(
      extended,
      signal,
      (fraction) => progress.push(fraction),
      REGISTRY_ORDER
    )
    gate.resolve()
    await Promise.all([first, second])
    expect(progress).toEqual([0.5, 0.75, 1])
    expect(installRuntimeArchive.mock.calls.map(([step]) => step.archive)).toEqual([cpu.steps[0].archive, gpu])
  })

  it('isolates throwing progress listeners during replay and live updates', async () => {
    const [plan] = runtimeArtifactManager.plan(['onnxruntime-node'], undefined)
    const signal = new AbortController().signal
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    installRuntimeArchive.mockImplementationOnce(async (_item, _signal, report) => {
      report(0.25)
      started.resolve()
      await gate.promise
      report(1)
    })
    const progress = vi.fn()
    const first = runtimeArtifactManager.ensure(plan, signal, progress, REGISTRY_ORDER)
    await started.promise
    const broken = vi.fn(() => {
      throw new Error('observer failed')
    })
    const second = runtimeArtifactManager.ensure(plan, signal, broken, REGISTRY_ORDER)
    const result = Promise.allSettled([first, second])
    await vi.waitFor(() => expect(broken).toHaveBeenCalled())
    gate.resolve()
    expect((await result).map((r) => r.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(progress).toHaveBeenLastCalledWith(1)
  })

  it('lets one caller cancel without aborting another caller awaiting the same install', async () => {
    let finishInstall: (() => void) | undefined
    let sharedSignal: AbortSignal | undefined
    installRuntimeArchive.mockImplementation(
      (_artifact, signal: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          sharedSignal = signal
          finishInstall = resolve
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    const firstController = new AbortController()
    const secondController = new AbortController()

    const first = ensureArtifact(firstController.signal)
    const second = ensureArtifact(secondController.signal)
    firstController.abort(new Error('first caller cancelled'))

    await expect(first).rejects.toThrow('first caller cancelled')
    expect(sharedSignal?.aborted).toBe(false)

    finishInstall?.()
    await expect(second).resolves.toBeUndefined()
    expect(installRuntimeArchive).toHaveBeenCalledOnce()
  })

  it('starts a fresh install for a caller arriving while an aborted install drains', async () => {
    let finishDrain: (() => void) | undefined
    installRuntimeArchive
      .mockImplementationOnce(
        (_artifact, signal: AbortSignal) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                finishDrain = () => reject(signal.reason)
              },
              { once: true }
            )
          })
      )
      .mockResolvedValueOnce(undefined)
    const firstController = new AbortController()
    const lateController = new AbortController()

    const first = ensureArtifact(firstController.signal)
    await vi.waitFor(() => expect(installRuntimeArchive).toHaveBeenCalledOnce())
    firstController.abort(new Error('first caller cancelled'))
    await vi.waitFor(() => expect(finishDrain).toBeDefined())

    const late = ensureArtifact(lateController.signal)
    expect(installRuntimeArchive).toHaveBeenCalledOnce()

    finishDrain?.()
    await expect(first).rejects.toThrow('first caller cancelled')
    await expect(late).resolves.toBeUndefined()
    expect(installRuntimeArchive).toHaveBeenCalledTimes(2)
  })

  it('does not release the last caller until the install it cancelled has drained', async () => {
    let finishDrain: (() => void) | undefined
    installRuntimeArchive.mockImplementationOnce(
      (_artifact, signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              finishDrain = () => reject(signal.reason)
            },
            { once: true }
          )
        })
    )
    const controller = new AbortController()

    const only = ensureArtifact(controller.signal)
    await vi.waitFor(() => expect(installRuntimeArchive).toHaveBeenCalledOnce())
    let settled = false
    only.catch(() => {
      settled = true
    })
    controller.abort(new Error('cancelled'))
    await vi.waitFor(() => expect(finishDrain).toBeDefined())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(false)

    finishDrain?.()
    await expect(only).rejects.toThrow('cancelled')
  })
})

describe('shared artifact removal coordination', () => {
  it('admits a reservation before a later removal can observe the artifact as unused', async () => {
    const reservation = runtimeArtifactManager.reserve(['onnxruntime-node'], new AbortController().signal)
    const removal = runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)

    const release = await reservation
    await expect(removal).resolves.toBe(false)
    expect(removeArtifact).not.toHaveBeenCalled()
    release()
  })

  it('does not remove an artifact reserved by a bundle attempt', async () => {
    const controller = new AbortController()
    const release = await runtimeArtifactManager.reserve(['onnxruntime-node'], controller.signal)

    await expect(runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)).resolves.toBe(false)
    expect(removeArtifact).not.toHaveBeenCalled()

    release()
    await expect(runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)).resolves.toBe(true)
    expect(removeArtifact).toHaveBeenCalledOnce()
  })

  it('waits for an active removal before granting a new reservation', async () => {
    let finishRemoval: (() => void) | undefined
    removeArtifact.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRemoval = resolve
        })
    )
    const removal = runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)
    await vi.waitFor(() => expect(finishRemoval).toBeDefined())

    let acquired = false
    const reservation = runtimeArtifactManager
      .reserve(['onnxruntime-node'], new AbortController().signal)
      .then((release) => {
        acquired = true
        return release
      })
    await Promise.resolve()
    expect(acquired).toBe(false)

    finishRemoval?.()
    await expect(removal).resolves.toBe(true)
    const release = await reservation
    expect(acquired).toBe(true)
    release()
  })

  it('coalesces concurrent removals into one artifact deletion', async () => {
    let finishRemoval: (() => void) | undefined
    removeArtifact.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRemoval = resolve
        })
    )

    const first = runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)
    const second = runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)
    await vi.waitFor(() => expect(finishRemoval).toBeDefined())

    expect(removeArtifact).toHaveBeenCalledOnce()
    finishRemoval?.()
    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
  })

  it('waits for an aborted install to drain before deleting the artifact', async () => {
    let finishInstall: (() => void) | undefined
    installRuntimeArchive.mockImplementationOnce(
      (_artifact, signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              finishInstall = () => reject(signal.reason)
            },
            { once: true }
          )
        })
    )
    const install = ensureArtifact(new AbortController().signal)
    await vi.waitFor(() => expect(installRuntimeArchive).toHaveBeenCalledOnce())

    const removal = runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)
    await vi.waitFor(() => expect(finishInstall).toBeDefined())
    expect(removeArtifact).not.toHaveBeenCalled()

    finishInstall?.()
    await expect(install).rejects.toThrow('shared artifact removed')
    await expect(removal).resolves.toBe(true)
    expect(removeArtifact).toHaveBeenCalledOnce()
  })

  it('can cancel while waiting for an active removal', async () => {
    let finishRemoval: (() => void) | undefined
    removeArtifact.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRemoval = resolve
        })
    )
    const removal = runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)
    await vi.waitFor(() => expect(finishRemoval).toBeDefined())
    const controller = new AbortController()

    const reservation = runtimeArtifactManager.reserve(['onnxruntime-node'], controller.signal)
    controller.abort(new Error('bundle download cancelled'))

    await expect(reservation).rejects.toThrow('bundle download cancelled')
    finishRemoval?.()
    await expect(removal).resolves.toBe(true)
  })

  it('allows reservation and removal to retry after a failed deletion', async () => {
    let failRemoval: (() => void) | undefined
    removeArtifact.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          failRemoval = () => reject(new Error('disk busy'))
        })
    )
    const removal = runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)
    void removal.catch(() => {})
    await vi.waitFor(() => expect(failRemoval).toBeDefined())
    const reservation = runtimeArtifactManager.reserve(['onnxruntime-node'], new AbortController().signal)

    failRemoval?.()

    await expect(removal).rejects.toThrow('disk busy')
    const release = await reservation
    release()

    await expect(runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)).resolves.toBe(true)
    expect(removeArtifact).toHaveBeenCalledTimes(2)
  })

  it('does not start an install while the artifact directory is being removed', async () => {
    let finishRemoval: (() => void) | undefined
    removeArtifact.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRemoval = resolve
        })
    )
    const removal = runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)
    await vi.waitFor(() => expect(finishRemoval).toBeDefined())

    const install = ensureArtifact(new AbortController().signal)
    expect(installRuntimeArchive).not.toHaveBeenCalled()

    finishRemoval?.()
    await removal
    await install
    expect(installRuntimeArchive).toHaveBeenCalledOnce()
  })
})
