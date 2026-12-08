import { release } from 'node:os'

import type { ContainerRequest } from '@microsoft/mxc-sdk/v1'

import { SandboxError } from '../../host/SandboxError.js'
import type { EffectivePolicy, SandboxProbe, SandboxSpec } from '../../types.js'
import type { LaunchOptions, SandboxBackend } from '../types.js'
import { formatMxcError } from './errors.js'
import { createLease } from './lease.js'
import { compilePolicy } from './policy.js'

interface CachedHostDiscovery {
  readonly checks: SandboxProbe['checks']
  readonly limitations: readonly string[]
}

function appendUniqueLimitations(
  current: readonly string[] | undefined,
  additions: readonly string[]
): string[] | undefined {
  const merged = [...(current ?? [])]
  for (const warning of additions) {
    if (warning && !merged.includes(warning)) merged.push(warning)
  }
  return merged.length > 0 ? merged : undefined
}

export class MxcBackend implements SandboxBackend {
  private readonly backendName =
    process.platform === 'win32' ? 'processcontainer' : process.platform === 'linux' ? 'bubblewrap' : 'seatbelt'
  readonly id = `mxc-${this.backendName}`
  private hostCache?: CachedHostDiscovery

  async probe(spec: SandboxSpec): Promise<SandboxProbe> {
    return this.probeWithPolicy(spec, undefined, false)
  }

  private async discoverHost(request: ContainerRequest, useCache: boolean): Promise<CachedHostDiscovery> {
    if (useCache && this.hostCache) return this.hostCache
    let limitations: string[] = []
    if (process.platform === 'win32') {
      const build = Number(release().split('.')[2])
      if (build < 22631)
        throw new SandboxError(
          'BACKEND_UNAVAILABLE',
          'This adapter requires Windows 11 23H2 or newer; MXC officially supports 24H2+'
        )
      if (build < 26100)
        limitations =
          appendUniqueLimitations(limitations, [
            'Windows 11 23H2 is below the MXC supported floor (24H2); this host is experimental.'
          ]) ?? []
      const [major, minor] = process.versions.node.split('.').map(Number)
      if (!((major === 24 && minor >= 21) || (major === 26 && minor >= 8) || major > 26))
        throw new SandboxError('BACKEND_UNAVAILABLE', 'MXC Windows stdio requires Node 24.21+ (24.x) or 26.8+')
    }
    const { getAvailableBackends, probe } = await import('@microsoft/mxc-sdk/v1')
    const backendName = this.backendName
    const discovered = getAvailableBackends().find((backend) => backend.backend === backendName)
    if (!discovered)
      throw new SandboxError(
        'BACKEND_UNAVAILABLE',
        process.platform === 'linux'
          ? 'MXC Bubblewrap is unavailable; install bubblewrap 0.5.0+ and enable unprivileged user namespaces'
          : `MXC ${backendName} is unavailable on this host`
      )
    limitations = appendUniqueLimitations(limitations, discovered.warnings ?? []) ?? []
    const checks: SandboxProbe['checks'] = [
      { feature: this.id, status: 'supported' },
      ...(discovered.capabilities ?? [])
        .filter((capability) => capability !== 'unknown')
        .map((capability) => ({ feature: `${this.id}:${capability}`, status: 'supported' as const }))
    ]
    if (process.platform === 'win32') {
      const assessment = probe(request)
      if (assessment.error || assessment.tier !== 'base-container')
        throw new SandboxError(
          'BACKEND_UNAVAILABLE',
          assessment.error ??
            (assessment.tier
              ? `Unsupported Windows isolation tier: ${assessment.tier}; BaseContainer is required`
              : 'No Windows BaseContainer isolation tier is available')
        )
      limitations = appendUniqueLimitations(limitations, assessment.warnings ?? []) ?? []
    }
    const cached: CachedHostDiscovery = { checks, limitations }
    this.hostCache = cached
    return cached
  }

  private async probeWithPolicy(
    spec: SandboxSpec,
    compiled?: ReturnType<typeof compilePolicy>,
    useCache = false
  ): Promise<SandboxProbe> {
    const base = {
      environment: {
        id: spec.environmentId,
        kind: 'native' as const,
        os: process.platform === 'darwin' ? 'macos' : process.platform
      },
      backend: { id: this.id, version: '1.2.0' },
      requirements: [] as SandboxProbe['requirements']
    }
    try {
      if (!['darwin', 'win32', 'linux'].includes(process.platform))
        throw new SandboxError('BACKEND_UNAVAILABLE', 'This MXC adapter supports macOS, Windows and Linux')
      const { request, effectivePolicy } = compiled ?? compilePolicy(spec)
      const host = await this.discoverHost(request, useCache)
      const preview: EffectivePolicy = {
        ...effectivePolicy,
        limitations: appendUniqueLimitations(effectivePolicy.limitations, host.limitations)
      }
      return {
        ...base,
        status: 'ready',
        checks: host.checks.map((check) => ({ ...check })),
        policyPreview: preview
      }
    } catch (error) {
      return {
        ...base,
        status: 'unavailable',
        checks: [{ feature: this.id, status: 'unsupported', reason: formatMxcError(error) }]
      }
    }
  }

  launch(instanceId: string, spec: SandboxSpec, options?: LaunchOptions) {
    if (!['darwin', 'win32', 'linux'].includes(process.platform))
      throw new SandboxError('BACKEND_UNAVAILABLE', 'This MXC adapter supports macOS, Windows and Linux')
    const policy = compilePolicy(spec)
    const lease = createLease(
      spec,
      async () => {
        const assessment = await this.probeWithPolicy(spec, policy, true)
        if (assessment.status !== 'ready')
          throw new SandboxError(
            assessment.status === 'setup-required' ? 'SETUP_REQUIRED' : 'BACKEND_UNAVAILABLE',
            [
              ...assessment.requirements.map((requirement) => requirement.message),
              ...assessment.checks.map((check) => check.reason).filter(Boolean)
            ].join('; ')
          )
        return {
          request: { ...policy.request, containerName: `cherry-${instanceId}` },
          effectivePolicy: assessment.policyPreview
        }
      },
      options
    )
    void lease.failure.then((error) => {
      if (error.code === 'BACKEND_UNAVAILABLE') this.hostCache = undefined
    })
    return lease
  }
}
