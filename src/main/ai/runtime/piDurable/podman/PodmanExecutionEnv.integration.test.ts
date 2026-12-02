import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { detectPodmanAvailability } from './detectPodman'
import { buildPodmanMountTable } from './pathMapper'
import { PodmanExecutionEnv } from './PodmanExecutionEnv'

const podmanStatus = await detectPodmanAvailability({ force: true })

describe.runIf(podmanStatus.available && process.env.RUN_PODMAN_INTEGRATION === '1')(
  'PodmanExecutionEnv live integration',
  () => {
    let tempRoot = ''
    let workspaceDir = ''
    let roMountDir = ''
    let outsideSecretFile = ''
    let env: PodmanExecutionEnv

    beforeAll(async () => {
      tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-podman-it-'))
      workspaceDir = path.join(tempRoot, 'workspace')
      roMountDir = path.join(tempRoot, 'readonly-data')
      outsideSecretFile = path.join(tempRoot, 'host-secret.txt')
      await fs.mkdir(workspaceDir, { recursive: true })
      await fs.mkdir(roMountDir, { recursive: true })
      await fs.writeFile(path.join(roMountDir, 'info.txt'), 'readonly-content\n', 'utf8')
      await fs.writeFile(outsideSecretFile, 'TOP_SECRET_HOST_DATA\n', 'utf8')

      const mounts = buildPodmanMountTable({
        workspacePath: workspaceDir,
        extraMounts: [{ hostPath: roMountDir, readOnly: true }]
      })
      env = new PodmanExecutionEnv({
        sessionId: 'integration-test',
        mounts,
        network: 'none'
      })
    }, 60_000)

    afterAll(async () => {
      await env?.cleanup(BACKGROUND_CONTEXT)
      if (tempRoot) {
        await fs.rm(tempRoot, { recursive: true, force: true })
      }
    }, 30_000)

    it('reads, writes, and lists inside /workspace and syncs to host', async () => {
      const writeRes = await env.writeFile('/workspace/hello.txt', 'hello from podman\nline two\n', BACKGROUND_CONTEXT)
      expect(writeRes.ok).toBe(true)

      // File is visible on host inside workspaceDir
      const hostContent = await fs.readFile(path.join(workspaceDir, 'hello.txt'), 'utf8')
      expect(hostContent).toBe('hello from podman\nline two\n')

      // Reading via container path works
      const readRes = await env.readTextFile('/workspace/hello.txt', BACKGROUND_CONTEXT)
      expect(readRes.ok).toBe(true)
      if (readRes.ok) {
        expect(readRes.value).toContain('hello from podman')
      }

      // Reading via host path transparently maps to container path
      const readHostRes = await env.readTextFile(path.join(workspaceDir, 'hello.txt'), BACKGROUND_CONTEXT)
      expect(readHostRes.ok).toBe(true)
      if (readHostRes.ok) {
        expect(readHostRes.value).toContain('line two')
      }
    }, 30_000)

    it('enforces read-only mounts and isolates unmounted host files', async () => {
      const roRead = await env.readTextFile('/mnt/readonly-data/info.txt', BACKGROUND_CONTEXT)
      expect(roRead.ok).toBe(true)
      if (roRead.ok) {
        expect(roRead.value).toContain('readonly-content')
      }

      const roWrite = await env.writeFile('/mnt/readonly-data/hack.txt', 'nope', BACKGROUND_CONTEXT)
      expect(roWrite.ok).toBe(false)

      // Host file outside workspace/mounts is inaccessible inside container
      const escapeOutput: string[] = []
      const escapeRes = await env.exec(
        `cat "${outsideSecretFile}"`,
        {
          onOutput: (text) => {
            escapeOutput.push(text)
          }
        },
        BACKGROUND_CONTEXT
      )
      expect(escapeRes.ok).toBe(true)
      if (escapeRes.ok) {
        expect(escapeRes.value.exitCode).not.toBe(0)
        expect(escapeOutput.join('')).not.toContain('TOP_SECRET_HOST_DATA')
      }
    }, 30_000)

    it('runs shell commands inside container with streaming output and network disabled', async () => {
      const streamed: string[] = []
      const execRes = await env.exec(
        'pwd && uname -s && echo "stream-check"',
        {
          onOutput: (text) => {
            streamed.push(text)
          }
        },
        BACKGROUND_CONTEXT
      )
      expect(execRes.ok).toBe(true)
      if (execRes.ok) {
        expect(execRes.value.exitCode).toBe(0)
      }
      const combined = streamed.join('')
      expect(combined).toContain('/workspace')
      expect(combined).toContain('Linux')
      expect(combined).toContain('stream-check')
    }, 30_000)
  }
)
