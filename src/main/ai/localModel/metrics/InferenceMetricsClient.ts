import { spawn, type ChildProcessByStdio } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'

import { app } from 'electron'
import * as z from 'zod'

import { loggerService } from '@logger'

const logger = loggerService.withContext('InferenceMetricsClient')

const IDLE_SHUTDOWN_MS = 10_000
const SAMPLE_TIMEOUT_MS = 1_500

const helperResponseSchema = z.object({
  timestampMs: z.number(),
  cpuTemp: z.number().optional(),
  gpuTemp: z.number().optional(),
  gpu: z.number().min(0).max(100).optional(),
  gpuBytes: z.number().nonnegative().optional(),
  anePowerWatts: z.number().nonnegative().optional(),
  aneReadBps: z.number().nonnegative().optional(),
  aneWriteBps: z.number().nonnegative().optional(),
  processes: z
    .record(
      z.string(),
      z.object({
        memoryBytes: z.number().nonnegative(),
        cpuNs: z.number().nonnegative(),
        gpuNs: z.number().nonnegative().optional()
      })
    )
    .optional()
})

type HelperResponse = z.infer<typeof helperResponseSchema>

export interface NativeMetricsSnapshot {
  cpuTemp?: number
  gpuTemp?: number
  gpu?: number
  gpuBytes?: number
  npuPowerWatts?: number
  npuReadBps?: number
  npuWriteBps?: number
  modelMetrics?: {
    cpu?: number
    gpu?: number
    memoryBytes?: number
  }
}

export function resolveHelperPath(): string | undefined {
  if (process.platform !== 'darwin') return undefined
  const candidates = app?.isPackaged
    ? [path.join(process.resourcesPath, '..', 'Helpers', 'cherry-inference-metrics')]
    : [
        path.join(
          app?.getAppPath?.() ?? process.cwd(),
          'native',
          'inference-metrics',
          'dist',
          `darwin-${process.arch}`,
          'cherry-inference-metrics'
        )
      ]
  return candidates.find((candidate) => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

export class InferenceMetricsClient {
  private child?: ChildProcessByStdio<Writable, Readable, null>
  private buffer = ''
  private pending?: {
    resolve: (value: HelperResponse | undefined) => void
    timer: ReturnType<typeof setTimeout>
  }
  private idleTimer?: ReturnType<typeof setTimeout>
  private previous?: {
    timestampMs: number
    processes: Map<number, { cpuNs: number; gpuNs?: number }>
  }
  private inFlight?: Promise<NativeMetricsSnapshot | undefined>

  constructor(private readonly helperPathResolver: () => string | undefined = resolveHelperPath) {}

  async sample(pids: readonly number[]): Promise<NativeMetricsSnapshot | undefined> {
    if (this.inFlight) return this.inFlight
    const task = this.runSample(pids).finally(() => {
      if (this.inFlight === task) this.inFlight = undefined
    })
    this.inFlight = task
    return task
  }

  private async runSample(pids: readonly number[]): Promise<NativeMetricsSnapshot | undefined> {
    const child = this.ensureProcess()
    if (!child) return undefined
    this.bumpIdleTimer()

    const uniquePids = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))]
    const raw = await new Promise<HelperResponse | undefined>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending?.resolve === resolve) {
          this.pending = undefined
          this.stop()
          resolve(undefined)
        }
      }, SAMPLE_TIMEOUT_MS)
      timer.unref?.()
      this.pending = { resolve, timer }
      try {
        child.stdin.write(JSON.stringify({ op: 'sample', pids: uniquePids }) + '\n')
      } catch {
        clearTimeout(timer)
        this.pending = undefined
        this.stop()
        resolve(undefined)
      }
    })
    if (!raw) return undefined
    return this.toSnapshot(raw, uniquePids)
  }

  private toSnapshot(raw: HelperResponse, pids: readonly number[]): NativeMetricsSnapshot {
    const nextProcesses = new Map<number, { cpuNs: number; gpuNs?: number }>()
    let totalMemory = 0
    let hasMemory = false
    let deltaCpuNs = 0
    let hasCpuDelta = false
    let deltaGpuNs = 0
    let hasGpuDelta = false

    const elapsedMs = this.previous ? raw.timestampMs - this.previous.timestampMs : 0
    for (const pid of pids) {
      const current = raw.processes?.[String(pid)]
      if (!current) continue
      nextProcesses.set(pid, { cpuNs: current.cpuNs, gpuNs: current.gpuNs })
      totalMemory += current.memoryBytes
      hasMemory = true

      const prev = this.previous?.processes.get(pid)
      if (prev && elapsedMs > 0) {
        if (current.cpuNs >= prev.cpuNs) {
          deltaCpuNs += current.cpuNs - prev.cpuNs
          hasCpuDelta = true
        }
        if (current.gpuNs !== undefined && prev.gpuNs !== undefined && current.gpuNs >= prev.gpuNs) {
          deltaGpuNs += current.gpuNs - prev.gpuNs
          hasGpuDelta = true
        }
      }
    }
    this.previous = { timestampMs: raw.timestampMs, processes: nextProcesses }

    const cpuCores = Math.max(1, os.cpus().length)
    const modelCpu =
      hasCpuDelta && elapsedMs > 0
        ? Math.min(100, Math.max(0, (deltaCpuNs / 1e6 / (elapsedMs * cpuCores)) * 100))
        : undefined
    const modelGpu =
      hasGpuDelta && elapsedMs > 0 ? Math.min(100, Math.max(0, (deltaGpuNs / 1e6 / elapsedMs) * 100)) : undefined
    const hasModelMetrics = hasMemory || modelCpu !== undefined || modelGpu !== undefined

    return {
      ...(raw.cpuTemp !== undefined && { cpuTemp: raw.cpuTemp }),
      ...(raw.gpuTemp !== undefined && { gpuTemp: raw.gpuTemp }),
      ...(raw.gpu !== undefined && { gpu: raw.gpu }),
      ...(raw.gpuBytes !== undefined && { gpuBytes: raw.gpuBytes }),
      ...(raw.anePowerWatts !== undefined && { npuPowerWatts: raw.anePowerWatts }),
      ...(raw.aneReadBps !== undefined && { npuReadBps: raw.aneReadBps }),
      ...(raw.aneWriteBps !== undefined && { npuWriteBps: raw.aneWriteBps }),
      ...(hasModelMetrics && {
        modelMetrics: {
          ...(modelCpu !== undefined && { cpu: modelCpu }),
          ...(modelGpu !== undefined && { gpu: modelGpu }),
          ...(hasMemory && { memoryBytes: totalMemory })
        }
      })
    }
  }

  private ensureProcess(): ChildProcessByStdio<Writable, Readable, null> | undefined {
    if (this.child && !this.child.killed && this.child.exitCode === null) return this.child
    const binary = this.helperPathResolver()
    if (!binary) return undefined
    try {
      const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'ignore'] })
      this.child = child
      this.buffer = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => this.handleStdout(chunk))
      child.on('exit', () => {
        if (this.child === child) this.child = undefined
        this.settlePending(undefined)
      })
      child.on('error', (error) => {
        logger.warn('Native inference-metrics helper failed', { error: String(error) })
        if (this.child === child) this.child = undefined
        this.settlePending(undefined)
      })
      return child
    } catch (error) {
      logger.warn('Failed to spawn native inference-metrics helper', { error: String(error) })
      return undefined
    }
  }

  private handleStdout(chunk: string) {
    this.buffer += chunk
    let newline = this.buffer.indexOf('\n')
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      newline = this.buffer.indexOf('\n')
      if (!line) continue
      try {
        const parsed = helperResponseSchema.safeParse(JSON.parse(line))
        this.settlePending(parsed.success ? parsed.data : undefined)
      } catch {
        this.settlePending(undefined)
      }
    }
  }

  private settlePending(value: HelperResponse | undefined) {
    if (!this.pending) return
    const { resolve, timer } = this.pending
    this.pending = undefined
    clearTimeout(timer)
    resolve(value)
  }

  private bumpIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.stop()
    }, IDLE_SHUTDOWN_MS)
    this.idleTimer.unref?.()
  }

  stop() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    this.settlePending(undefined)
    this.previous = undefined
    const child = this.child
    this.child = undefined
    if (!child) return
    try {
      child.stdin.end('{"op":"quit"}\n')
    } catch {
      // Ignore broken pipe when shutting down.
    }
    if (child.exitCode === null && !child.killed) {
      child.kill('SIGTERM')
    }
  }
}
