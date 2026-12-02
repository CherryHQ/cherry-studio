import * as os from 'node:os'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { buildPodmanMountTable, formatPodmanBindMountArg, PodmanPathMapper } from './pathMapper'

describe('Podman pathMapper', () => {
  const workspaceHost = path.resolve(os.tmpdir(), 'cherry-workspace')
  const extraA = path.resolve(os.tmpdir(), 'project-a')
  const extraB = path.resolve(os.tmpdir(), 'sub', 'project-a')
  const skillsHost = path.resolve(os.tmpdir(), 'cherry-skills')

  it('builds mount table with workspace, deduplicated extra mounts, and read-only skills', () => {
    const mounts = buildPodmanMountTable({
      workspacePath: workspaceHost,
      extraMounts: [
        { hostPath: extraA, readOnly: false },
        { hostPath: extraB, readOnly: true }
      ],
      skillPaths: [skillsHost]
    })

    expect(mounts).toEqual([
      { hostPath: workspaceHost, containerPath: '/workspace', readOnly: false, kind: 'workspace' },
      { hostPath: extraA, containerPath: '/mnt/project-a', readOnly: false, kind: 'extra' },
      { hostPath: extraB, containerPath: '/mnt/project-a-2', readOnly: true, kind: 'extra' },
      { hostPath: skillsHost, containerPath: '/skills/cherry-skills', readOnly: true, kind: 'skill' }
    ])
  })

  it('maps host paths to container paths and back (longest prefix wins)', () => {
    const nested = path.join(workspaceHost, 'nested')
    const mounts = buildPodmanMountTable({
      workspacePath: workspaceHost,
      extraMounts: [{ hostPath: nested, containerPath: '/mnt/nested', readOnly: true }]
    })
    const mapper = new PodmanPathMapper(mounts)

    expect(mapper.hostToContainer(path.join(workspaceHost, 'src', 'index.ts'))).toBe('/workspace/src/index.ts')
    expect(mapper.hostToContainer(path.join(nested, 'data.txt'))).toBe('/mnt/nested/data.txt')
    expect(mapper.hostToContainer(path.resolve(os.tmpdir(), 'outside', 'secret.txt'))).toBeUndefined()

    expect(mapper.containerToHost('/workspace/src/index.ts')).toBe(path.join(workspaceHost, 'src', 'index.ts'))
    expect(mapper.containerToHost('/mnt/nested/data.txt')).toBe(path.join(nested, 'data.txt'))
    expect(mapper.containerToHost('/etc/passwd')).toBeUndefined()
  })

  it('passes through container paths and relative paths in toContainerInput', () => {
    const mapper = new PodmanPathMapper(
      buildPodmanMountTable({
        workspacePath: workspaceHost
      })
    )

    expect(mapper.toContainerInput('/workspace/foo.ts')).toBe('/workspace/foo.ts')
    expect(mapper.toContainerInput('src/foo.ts')).toBe('src/foo.ts')
    expect(mapper.toContainerInput(path.join(workspaceHost, 'bar.ts'))).toBe('/workspace/bar.ts')
  })

  it('formats podman --mount arguments safely', () => {
    expect(
      formatPodmanBindMountArg({
        hostPath: '/tmp/my-dir',
        containerPath: '/workspace',
        readOnly: false,
        kind: 'workspace'
      })
    ).toBe('type=bind,source=/tmp/my-dir,target=/workspace')

    expect(
      formatPodmanBindMountArg({
        hostPath: '/tmp/my-dir',
        containerPath: '/mnt/docs',
        readOnly: true,
        kind: 'extra'
      })
    ).toBe('type=bind,source=/tmp/my-dir,target=/mnt/docs,readonly=true')
  })
})
