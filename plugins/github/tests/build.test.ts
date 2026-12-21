import { execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, onTestFinished } from 'vitest'

import { sourceBoundary } from '../sourceBoundary'

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-build-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

it('builds the reviewed GitHub sources with local utilities and external host dependencies', () => {
  const dir = tempDir()
  const output = join(dir, 'build')
  execSync('pnpm --dir plugins/github run build', {
    env: { ...process.env, GITHUB_PLUGIN_OUT_DIR: output, NODE_ENV: 'production' }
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

it('checks provider imports before Vite bundles them, independent of the contract directory name', async () => {
  const { build } = await import('vite')
  const root = tempDir()
  const entry = join(root, 'example.ts')
  const peer = join(root, 'node_modules/@example/provider')
  mkdirSync(join(peer, 'dist/public'), { recursive: true })
  writeFileSync(join(peer, 'package.json'), JSON.stringify({ exports: { './contract': './dist/public/api.js' } }))
  const contract = join(peer, 'dist/public/api.js')
  writeFileSync(join(peer, 'dist/server.js'), 'export const token = "private"')
  const compile = () =>
    build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [sourceBoundary(root, ['@example/provider'], 'ui')],
      build: { write: false, lib: { entry, formats: ['es'], fileName: 'probe' } }
    })
  for (const id of [
    'node:fs',
    '@cherrystudio/plugin-sdk/host',
    '@cherrystudio/plugin-vcs/contract',
    '@cherrystudio/plugin-vcs/server',
    '@cherrystudio/plugin-vcs/ui',
    '@cherrystudio/plugin-vcs/src/contract'
  ]) {
    writeFileSync(entry, `import * as dep from '${id}'; export default dep`)
    await expect(compile()).rejects.toThrow(`Unsupported ui import: ${id}`)
  }
  writeFileSync(entry, "export {token} from '@example/provider/contract'")
  writeFileSync(contract, 'export {token} from "../server.js"')
  await expect(compile()).rejects.toThrow(/outside contract/)
  writeFileSync(contract, 'export { defineUiPlugin as token } from "@cherrystudio/plugin-sdk/ui"')
  await expect(compile()).rejects.toThrow('Unsupported contract import')
  writeFileSync(contract, 'export const token = "sample.public"')
  const result = await compile()
  const output = [result].flat()[0]
  if (!('output' in output)) throw new Error('Expected a Vite bundle')
  expect(output.output[0].code).toContain('sample.public')
})
