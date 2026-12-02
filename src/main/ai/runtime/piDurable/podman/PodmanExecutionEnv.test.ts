import { describe, expect, it } from 'vitest'

import { buildPodmanRunArgs } from './PodmanExecutionEnv'

describe('buildPodmanRunArgs', () => {
  it('constructs hardened podman run args with network=none and mounts', () => {
    const args = buildPodmanRunArgs({
      containerName: 'cherry-pi-test-123',
      sessionId: 'session-123',
      image: 'docker.io/library/node:22-slim',
      network: 'none',
      mounts: [
        { hostPath: '/host/ws', containerPath: '/workspace', readOnly: false, kind: 'workspace' },
        { hostPath: '/host/docs', containerPath: '/mnt/docs', readOnly: true, kind: 'extra' }
      ],
      piEnvHostDir: '/host/pi-durable/dist/env',
      workerHostDir: '/host/worker-dir',
      env: { FOO: 'bar' }
    })

    expect(args).toContain('run')
    expect(args).toContain('--rm')
    expect(args).toContain('--init')
    expect(args).toContain('--cap-drop=ALL')
    expect(args).toContain('--security-opt=no-new-privileges')
    expect(args).toContain('--network=none')
    expect(args).toContain('cherry-studio.managed=true')
    expect(args).toContain('type=bind,source=/host/ws,target=/workspace')
    expect(args).toContain('type=bind,source=/host/docs,target=/mnt/docs,readonly=true')
    expect(args).toContain('type=bind,source=/host/pi-durable/dist/env,target=/opt/pi-env,readonly=true')
    expect(args).toContain('type=bind,source=/host/worker-dir,target=/opt/cherry-worker,readonly=true')
    expect(args).toContain('FOO=bar')
    expect(args.slice(-3)).toEqual(['docker.io/library/node:22-slim', 'node', '/opt/cherry-worker/worker.mjs'])
  })

  it('omits --network=none when network is default', () => {
    const args = buildPodmanRunArgs({
      containerName: 'cherry-pi-test-net',
      sessionId: 'session-net',
      image: 'node:22-slim',
      network: 'default',
      mounts: [{ hostPath: '/host/ws', containerPath: '/workspace', readOnly: false, kind: 'workspace' }],
      piEnvHostDir: '/host/env',
      workerHostDir: '/host/worker'
    })

    expect(args).not.toContain('--network=none')
  })
})
