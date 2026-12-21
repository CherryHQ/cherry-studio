import { execSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, onTestFinished } from 'vitest'

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-build-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

it('builds the reviewed GitHub sources with local utilities and external host dependencies', () => {
  const dir = tempDir()
  const output = join(dir, 'build')
  execSync('pnpm --dir plugins/github run build', {
    env: { ...process.env, CHERRY_PLUGIN_OUT_DIR: output, NODE_ENV: 'production' }
  })
  const manifest = readFileSync('plugins/github/plugin.json')
  expect(readFileSync(join(output, 'plugin.json'))).toEqual(manifest)
  const { name, version } = JSON.parse(manifest.toString())
  const read = (file: string) => readFileSync(join(output, 'com.cherryai.studio', file), 'utf8')
  const ui = read('ui/index.mjs')
  const server = read('server/index.mjs')
  for (const code of [server, ui]) {
    expect(code).not.toContain('builtin.github')
    expect(code).toContain(name)
    expect(code).toContain(version)
    expect(code).not.toContain('@cherrystudio/plugin-vcs/contract')
  }
  expect(server).toContain('vcs.repository')
  expect(server).toContain('@cherrystudio/plugin-sdk/server')
  expect(ui).toContain('@cherrystudio/plugin-sdk/ui')
  expect(ui).toContain('@cherrystudio/ui')
  expect(ui).not.toContain('node:')
  const css = read('ui/styles.css')
  expect(css).toContain(`@scope ([data-cherry-plugin="${name}"])`)
  expect(css).toContain('max-width: 130px')
  expect(css).toContain('.bg-warning-subtle')
  for (const utility of ['animate-in', 'fade-in-0', 'slide-in-from-right-4', 'slide-in-from-top-1', 'zoom-in-50']) {
    expect(css).toContain(`.motion-safe\\:${utility}`)
  }
  expect(css).toContain('@keyframes enter')
  expect(css).not.toContain('box-sizing: border-box')
}, 60000)
