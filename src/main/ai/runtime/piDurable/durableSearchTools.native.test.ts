import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { defineTool, type ToolExecutionApi } from '@earendil-works/pi-durable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tryTestRipgrepPath } from '@main/services/file/tree/__tests__/ripgrepTestUtils'

import { createDurableSearchTools } from './durableSearchTools'

const ripgrep = tryTestRipgrepPath()
const { binaryPath } = vi.hoisted(() => ({ binaryPath: { current: '' } }))
vi.mock('@main/utils/binaryResolver', () => ({ getBinaryPath: async () => binaryPath.current }))
vi.mock('@main/utils/binaryEnv', () => ({ getBinaryExecutionEnv: () => ({}) }))

describe('Pi Durable workspace search tools', () => {
  let root: string
  let workspace: string
  let outside: string

  beforeEach(() => {
    binaryPath.current = ripgrep ?? ''
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-durable-search-')))
    workspace = path.join(root, 'workspace')
    outside = path.join(root, 'outside')
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true })
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(workspace, 'notes.md'), 'needle in notes\n')
    fs.writeFileSync(path.join(workspace, 'src', 'app.ts'), 'first\nconst needle = 1\n')
    fs.writeFileSync(path.join(outside, 'secret.ts'), 'needle outside\n')
    fs.symlinkSync(outside, path.join(workspace, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  })

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  async function run(name: string, args: object, context = BACKGROUND_CONTEXT) {
    const tool = createDurableSearchTools(defineTool, workspace).find((candidate) => candidate.name === name)!
    const result = await tool.execute(args, {} as ToolExecutionApi, context)
    if (!('output' in result)) throw new Error('Expected a finished result')
    return (result.output ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('')
  }

  it('lists the working directory by default and a relative directory on request', async () => {
    const listing = await run('ls', {})
    expect(listing).toContain('notes.md')
    expect(listing).toContain('src')
    expect(listing).not.toContain('app.ts')
    expect(await run('ls', { path: 'src' })).toContain('app.ts')
    // The gate judges `@src` as `src`, so execution has to open the same directory.
    expect(await run('ls', { path: '@src' })).toContain('app.ts')
  })

  it('does not list through a symlink that leaves the requested directory', async () => {
    expect(await run('ls', { recursive: true })).not.toContain('secret.ts')
  })

  it('reports a missing directory as an error', async () => {
    await expect(run('ls', { path: 'missing' })).rejects.toThrow('Directory not found')
  })

  it.skipIf(!ripgrep)('greps the workspace, one directory, one file and a glob', async () => {
    const notes = path.join(workspace, 'notes.md')
    const app = path.join(workspace, 'src', 'app.ts')

    const everywhere = await run('grep', { pattern: 'needle' })
    expect(everywhere).toContain(notes)
    expect(everywhere).toContain(app)
    expect(everywhere).toContain('2: const needle = 1')

    for (const args of [{ path: 'src' }, { path: 'src/app.ts' }, { glob: '*.ts' }]) {
      const narrowed = await run('grep', { pattern: 'needle', ...args })
      expect(narrowed).toContain(app)
      expect(narrowed).not.toContain(notes)
    }
  })

  it.skipIf(!ripgrep)('finds files by glob from a relative directory', async () => {
    expect(await run('find', { pattern: '**/*.ts' })).toBe(path.join(workspace, 'src', 'app.ts'))
    expect(await run('find', { pattern: '*.ts', path: 'src' })).toBe(path.join(workspace, 'src', 'app.ts'))
  })

  it.skipIf(!ripgrep)('keeps symlinked files outside the searched path out of the results', async () => {
    expect(await run('grep', { pattern: 'needle' })).not.toContain('secret.ts')
    expect(await run('find', { pattern: '**/*.ts' })).not.toContain('secret.ts')
  })

  it.skipIf(!ripgrep)('searches a directory outside the workspace once the gate let the call through', async () => {
    expect(await run('grep', { pattern: 'needle', path: '../outside' })).toContain(path.join(outside, 'secret.ts'))
  })

  it.skipIf(process.platform === 'win32').each(['grep', 'find'])(
    'stops a running %s when the turn is aborted',
    { tags: ['native/macos'], timeout: 10_000 },
    async (name) => {
      // A stand-in binary that never exits: without the kill this waits for the 30 s search timeout.
      const stuck = path.join(root, 'stuck-rg')
      const started = path.join(root, 'started')
      fs.writeFileSync(stuck, `#!/bin/sh\n: > '${started}'\nexec sleep 60\n`, { mode: 0o755 })
      binaryPath.current = stuck
      const controller = new AbortController()
      const pending = run(name, { pattern: '*' }, { ...BACKGROUND_CONTEXT, abortSignal: controller.signal })
      const outcome = expect(pending).rejects.toThrow('stopped by the user')
      await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true))
      controller.abort(new Error('stopped by the user'))
      await outcome
    }
  )
})
