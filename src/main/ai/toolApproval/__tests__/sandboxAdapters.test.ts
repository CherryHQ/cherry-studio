import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { toClaudeCodeSandboxSettings } from '@main/ai/runtime/claudeCode/sandboxSettings'
import { toMxcGrants } from '@main/ai/runtime/piDurable/durableSandbox'
import { isSameOrInside } from '@main/utils/file'

import { resolveSandbox, type SandboxOverlay, type SandboxPolicy } from '../sandboxPolicy'

interface Answer {
  read: boolean
  write: boolean
  network: boolean
}

type Adapter = (policy: SandboxPolicy, home: string, sessionPaths: readonly string[]) => (probe: string) => Answer

const inside = (probe: string, entries: readonly string[]) => entries.some((entry) => isSameOrInside(probe, entry))

const adapters: Record<string, Adapter> = {
  'Claude Code': (policy, home, sessionPaths) => {
    const { filesystem, network } = toClaudeCodeSandboxSettings(policy, home)
    return (probe) => ({
      read: !inside(probe, filesystem?.denyRead ?? []) || inside(probe, filesystem?.allowRead ?? []),
      // The CLI lets a session write its working directory, added directories and temp roots itself.
      write: inside(probe, [...(filesystem?.allowWrite ?? []), ...sessionPaths]),
      network: (network?.allowedDomains ?? []).length > 0
    })
  },
  'Pi Durable (MXC)': (policy, _home, sessionPaths) => {
    const { filesystem, network } = toMxcGrants(policy, sessionPaths, [])
    return (probe) => ({
      read: inside(probe, [...filesystem.read, ...filesystem.write]),
      write: inside(probe, filesystem.write),
      network: network.mode !== 'deny'
    })
  }
}

const none = { read: false, write: false, network: false }
const readOnly = { read: true, write: false, network: false }
const readWrite = { read: true, write: true, network: false }

const cases: { name: string; overlay: SandboxOverlay; pathHasHome?: boolean; probes: Record<string, Answer> }[] = [
  {
    name: 'an empty overlay',
    overlay: {},
    probes: {
      '.ssh/id_ed25519': none,
      'notes.txt': none,
      'work/src/index.ts': readWrite,
      'data/memory.json': readWrite,
      'temp/scratch': readWrite,
      'logs/main.log': readOnly,
      '.local/bin/tool': readOnly,
      '.gitconfig': readOnly,
      'cache/pkg': none,
      'docs/readme.md': none
    }
  },
  {
    name: 'an overlay that adds a writable and readable paths, some of them dropped',
    overlay: { writablePaths: ['~/cache', '~'], readablePaths: ['~/docs', '~', '/', 'relative'] },
    probes: {
      '.ssh/id_ed25519': none,
      'notes.txt': none,
      'work/src/index.ts': readWrite,
      'logs/main.log': readOnly,
      'cache/pkg': readWrite,
      'docs/readme.md': readOnly,
      'relative/file': none
    }
  },
  {
    name: 'a login PATH that lists the home directory itself',
    overlay: {},
    pathHasHome: true,
    probes: {
      '.ssh/id_ed25519': none,
      'notes.txt': none,
      '.local/bin/tool': readOnly,
      'work/src/index.ts': readWrite
    }
  }
]

describe('shared sandbox policy table', () => {
  let home: string
  let sessionPaths: string[]

  beforeAll(async () => {
    home = await realpath(await mkdtemp(path.join(tmpdir(), 'cherry-sandbox-table-')))
    for (const dir of ['.ssh', 'work/src', 'data', 'temp', 'logs', '.local/bin', 'cache', 'docs', 'relative']) {
      await mkdir(path.join(home, dir), { recursive: true })
    }
    await writeFile(path.join(home, '.gitconfig'), '')
    sessionPaths = ['work', 'data', 'temp'].map((dir) => path.join(home, dir))
  })

  afterAll(async () => {
    await rm(home, { recursive: true, force: true })
  })

  describe.each(Object.entries(adapters))('%s', (_name, adapter) => {
    it.each(cases)('matches every probe for $name', async ({ overlay, pathHasHome, probes }) => {
      const resolved = await resolveSandbox(overlay, {
        homeDir: home,
        sessionPaths,
        logsDir: path.join(home, 'logs'),
        path: [
          ...(pathHasHome ? [home] : []),
          path.join(home, 'work', 'node_modules', '.bin'),
          path.join(home, '.local', 'bin')
        ].join(path.delimiter)
      })
      const answer = adapter(resolved!.policy, home, sessionPaths)

      const actual = Object.fromEntries(Object.keys(probes).map((probe) => [probe, answer(path.join(home, probe))]))
      expect(actual).toEqual(probes)
    })
  })
})
