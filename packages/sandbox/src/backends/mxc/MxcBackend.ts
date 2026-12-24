import type { ContainerRequest } from '@microsoft/mxc-sdk/v1'

import { SandboxError } from '../../host/SandboxError.js'
import type { EffectivePolicy, SandboxHostSupport, SandboxProbe, SandboxSpec } from '../../types.js'
import type { LaunchOptions, SandboxBackend } from '../types.js'
import { formatMxcError } from './errors.js'
import { checkHostSupport } from './hostSupport.js'
import { createLease } from './lease.js'
import { compilePolicy } from './policy.js'

interface CachedHostDiscovery {
  readonly checks: SandboxProbe['checks']
  readonly limitations: readonly string[]
}

type HostDiscoveryResult = ({ ok: true } & CachedHostDiscovery) | { ok: false; reason: string }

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

  getHostSupport(): SandboxHostSupport {
    return checkHostSupport()
  }

  async probe(spec: SandboxSpec): Promise<SandboxProbe> {
    return this.probeWithPolicy(spec, undefined, false)
  }

  private async discoverHost(
    request: ContainerRequest,
    hostSupport: Extract<SandboxHostSupport, { supported: true }>,
    useCache: boolean
  ): Promise<HostDiscoveryResult> {
    if (useCache && this.hostCache) return { ok: true, ...this.hostCache }
    let limitations = [...hostSupport.limitations]
    try {
      const { getAvailableBackends, probe } = await import('@microsoft/mxc-sdk/v1')
      const backendName = this.backendName
      const discovered = getAvailableBackends().find((backend) => backend.backend === backendName)
      if (!discovered) {
        return {
          ok: false,
          reason:
            process.platform === 'linux'
              ? 'MXC Bubblewrap is unavailable; install bubblewrap 0.5.0+ and enable unprivileged user namespaces'
              : `MXC ${backendName} is unavailable on this host`
        }
      }
      limitations = appendUniqueLimitations(limitations, discovered.warnings ?? []) ?? []
      const checks: SandboxProbe['checks'] = [
        { feature: this.id, status: 'supported' },
        ...(discovered.capabilities ?? [])
          .filter((capability) => capability !== 'unknown')
          .map((capability) => ({ feature: `${this.id}:${capability}`, status: 'supported' as const }))
      ]
      if (process.platform === 'win32') {
        const assessment = probe(request)
        if (assessment.error || assessment.tier !== 'base-container') {
          return {
            ok: false,
            reason:
              assessment.error ??
              (assessment.tier
                ? `Unsupported Windows isolation tier: ${assessment.tier}; BaseContainer is required`
                : 'No Windows BaseContainer isolation tier is available')
          }
        }
        limitations = appendUniqueLimitations(limitations, assessment.warnings ?? []) ?? []
      }
      const cached: CachedHostDiscovery = { checks, limitations }
      this.hostCache = cached
      return { ok: true, ...cached }
    } catch (error) {
      return { ok: false, reason: formatMxcError(error) }
    }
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
    const hostSupport = this.getHostSupport()
    if (!hostSupport.supported) {
      return {
        ...base,
        status: 'unavailable',
        checks: [{ feature: this.id, status: 'unsupported', reason: hostSupport.reason }]
      }
    }
    let resolvedPolicy: ReturnType<typeof compilePolicy>
    try {
      resolvedPolicy = compiled ?? compilePolicy(spec)
    } catch (error) {
      return {
        ...base,
        status: 'unavailable',
        checks: [{ feature: this.id, status: 'unsupported', reason: formatMxcError(error) }]
      }
    }
    const host = await this.discoverHost(resolvedPolicy.request, hostSupport, useCache)
    if (!host.ok) {
      return {
        ...base,
        status: 'unavailable',
        checks: [{ feature: this.id, status: 'unsupported', reason: host.reason }]
      }
    }
    const preview: EffectivePolicy = {
      ...resolvedPolicy.effectivePolicy,
      limitations: appendUniqueLimitations(resolvedPolicy.effectivePolicy.limitations, host.limitations)
    }
    return {
      ...base,
      status: 'ready',
      checks: host.checks.map((check) => ({ ...check })),
      policyPreview: preview
    }
  }

  launch(instanceId: string, spec: SandboxSpec, options?: LaunchOptions) {
    const hostSupport = this.getHostSupport()
    if (!hostSupport.supported) {
      return createLease(
        spec,
        async () => {
          throw new SandboxError('BACKEND_UNAVAILABLE', hostSupport.reason)
        },
        options
      )
    }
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
