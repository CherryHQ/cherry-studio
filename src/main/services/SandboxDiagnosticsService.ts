import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import { type DiagnosticGroup, type DiagnosticInteraction, runDiagnostics } from '@cherrystudio/sandbox/diagnostics'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { InputFor, OutputFor } from '@shared/ipc/types'

const logger = loggerService.withContext('SandboxDiagnosticsService')

@Injectable('SandboxDiagnosticsService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['SandboxService', 'WindowManager'])
export class SandboxDiagnosticsService extends BaseService {
  private runs = new Map<string, { controller: AbortController; done: Promise<unknown> }>()

  protected async onStop() {
    for (const run of this.runs.values()) run.controller.abort()
    await Promise.allSettled([...this.runs.values()].map((run) => run.done))
  }

  async probe(): Promise<OutputFor<'sandbox.probe'>> {
    const sandbox = application.get('SandboxService')
    const support = sandbox.getHostSupport()
    const assessment = await sandbox.probe()
    const hostSupport = support.supported
      ? ('supported' as const)
      : (support.code.toLowerCase() as 'unsupported_platform' | 'unsupported_os_version' | 'unsupported_node_version')
    const joinedReason =
      assessment.status !== 'ready'
        ? [
            ...assessment.requirements.map((requirement) => requirement.message),
            ...assessment.checks.map((check) => check.reason ?? '')
          ]
            .filter(Boolean)
            .join('; ')
        : ''
    const reason =
      assessment.status !== 'ready' ? joinedReason || (!support.supported ? support.reason : undefined) : undefined
    const hostLimitations = support.supported && support.limitations.length > 0 ? [...support.limitations] : undefined
    return {
      status: assessment.status,
      hostSupport,
      reason,
      hostLimitations,
      report: JSON.stringify({ versions: process.versions, ...assessment }, null, 2)
    }
  }

  async run(input: InputFor<'sandbox.run'>, senderId: string | null): Promise<OutputFor<'sandbox.run'>> {
    return this.withRun(senderId, (ownerId, signal) => this.execute(input, ownerId, signal))
  }

  async diagnose(input: InputFor<'sandbox.diagnose'>, senderId: string | null): Promise<OutputFor<'sandbox.diagnose'>> {
    return this.runDiagnostic(input.group, senderId)
  }

  async request(input: InputFor<'sandbox.request'>, senderId: string | null): Promise<OutputFor<'sandbox.request'>> {
    return this.runDiagnostic(input.kind, senderId, input)
  }

  async stopRun(senderId: string | null): Promise<void> {
    if (senderId) {
      const run = this.runs.get(senderId)
      run?.controller.abort()
      await run?.done
    }
  }

  private async runDiagnostic(group: DiagnosticGroup, senderId: string | null, interaction?: DiagnosticInteraction) {
    return this.withRun(senderId, async (ownerId, signal) => {
      const sandbox = application.get('SandboxService')
      const support = sandbox.getHostSupport()
      if (!support.supported) {
        const assessment = await sandbox.probe()
        return {
          results: [{ id: 'backend', status: 'unsupported' as const, expected: 'ready', actual: support.reason }],
          trace: interaction
            ? [{ step: 'error' as const, elapsedMs: 0, detail: JSON.stringify(assessment, null, 2) }]
            : [],
          report: JSON.stringify({ versions: process.versions, ...assessment }, null, 2)
        }
      }
      const cwd = await mkdtemp(path.join(sandbox.getTempRoot(), 'diagnostic-'))
      let removable = false
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 30000)
      try {
        const spec = await sandbox.createNodeSpec({
          ownerId,
          cwd,
          args: [],
          limits: { lifetimeMs: 30000, outputBytes: 65536 }
        })
        const result = await runDiagnostics(
          sandbox,
          group,
          spec,
          AbortSignal.any([signal, controller.signal]),
          interaction
        )
        removable = result.removable
        return { results: result.results, trace: result.trace, report: result.report }
      } finally {
        clearTimeout(timer)
        if (removable) await rm(cwd, { recursive: true, force: true })
        else logger.warn('Retaining diagnostic workspace after incomplete cleanup', { cwd })
      }
    })
  }

  private async withRun<T>(
    senderId: string | null,
    execute: (ownerId: string, signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    if (!this.isReady) throw new Error('Sandbox diagnostics service is not ready')
    const window = senderId ? application.get('WindowManager').getWindow(senderId) : undefined
    if (!senderId || !window || window.isDestroyed()) throw new Error('Sandbox requires a managed window')
    if (this.runs.has(senderId) || this.runs.size >= 4) throw new Error('Sandbox is busy')
    const controller = new AbortController()
    const stop = () => controller.abort()
    window.webContents.once('destroyed', stop)
    const done = execute(senderId, controller.signal)
    this.runs.set(senderId, { controller, done })
    try {
      return await done
    } finally {
      window.webContents.removeListener('destroyed', stop)
      this.runs.delete(senderId)
    }
  }

  private async execute(input: InputFor<'sandbox.run'>, ownerId: string, signal: AbortSignal) {
    const sandbox = application.get('SandboxService')
    const support = sandbox.getHostSupport()
    if (!support.supported) {
      return {
        stdout: '',
        stderr: '',
        report: JSON.stringify(
          {
            reason: 'startup-error',
            target: { status: 'not-started' },
            tree: 'gone',
            cleanup: 'complete',
            issues: [{ code: 'BACKEND_UNAVAILABLE', message: support.reason }],
            startupError: support.reason
          },
          null,
          2
        )
      }
    }
    const cwd = await mkdtemp(path.join(sandbox.getTempRoot(), 'run-'))
    let removable = true
    try {
      const script = path.join(cwd, 'script.cjs')
      await writeFile(script, input.code, { encoding: 'utf8', mode: 0o600 })
      const spec = await sandbox.createNodeSpec({
        ownerId,
        cwd,
        args: ['--preserve-symlinks-main', script],
        limits: { lifetimeMs: input.timeoutMs, outputBytes: 65536 }
      })
      const instance = sandbox.start(spec, { signal })
      removable = false
      // Drain immediately: waiting for readiness first can deadlock a noisy guest.
      const stdout = collectOutput(instance.stdout)
      const stderr = collectOutput(instance.stderr)
      const readiness = instance.ready.then(() => null, String)
      const completion = await instance.completion
      removable = completion.tree !== 'unknown' && completion.cleanup === 'complete'
      const [out, err, startupError] = await Promise.all([stdout, stderr, readiness])
      return {
        stdout: out,
        stderr: err,
        report: JSON.stringify({ ...completion, startupError }, null, 2)
      }
    } finally {
      if (removable) await rm(cwd, { recursive: true, force: true })
      else logger.warn('Retaining sandbox workspace after incomplete cleanup', { cwd })
    }
  }
}

async function collectOutput(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Buffer[] = []
  let remaining = 65536
  for await (const chunk of stream) {
    const part = Buffer.from(chunk.subarray(0, remaining))
    chunks.push(part)
    remaining -= part.length
  }
  return Buffer.concat(chunks).toString('utf8')
}
