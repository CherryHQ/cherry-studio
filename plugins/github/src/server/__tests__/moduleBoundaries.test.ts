import path from 'node:path'

import { createFileSystemLayer } from '@typescript/native/fs'
import { API } from '@typescript/native/sync'
import { describe, expect, it } from 'vitest'

const PLUGIN_ROOT = path.resolve(__dirname, '../../..')

/** Type-checks in-memory probe modules under one plugin tsconfig and returns each probe's diagnostics. */
function diagnoseProbes(tsconfig: string, probes: Record<string, string>): Record<string, string[]> {
  const files = Object.entries(probes).map(([name, source]) => ({ name, file: path.join(PLUGIN_ROOT, name), source }))
  using api = new API()
  const { options } = api.parseConfigFile(path.join(PLUGIN_ROOT, tsconfig))
  using snapshot = api.createSnapshot({
    fileSystem: createFileSystemLayer(files.map(({ file, source }) => [file, source])),
    createPrograms: [{ rootFiles: files.map(({ file }) => file), compilerOptions: options }]
  })
  const program = snapshot.operation.createdPrograms[0]
  return Object.fromEntries(
    files.map(({ name, file }) => [
      name,
      [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)].map((d) => d.text)
    ])
  )
}

describe('plugin-github TypeScript module boundaries', () => {
  it('allows React Worker components without window, Node or mixed button effects', () => {
    const diagnostics = diagnoseProbes('tsconfig.worker.json', {
      'src/worker/example.tsx': `import { mountView, ui } from '@cherrystudio/plugin-sdk/gen-ui/worker'
        mountView(() => <ui.Button id="filter" label="Filter" onClick={() => self.postMessage(1)} />)`,
      'src/worker/mixed.tsx': `import { ui } from '@cherrystudio/plugin-sdk/gen-ui/worker'
        export const business = <ui.Button id="open" label="Open" actionRef="one" />
        // @ts-expect-error A business action cannot also have a local callback.
        export const mixed = <ui.Button id="open" label="Open" actionRef="one" onClick={() => {}} />`,
      'src/worker/globals.ts': 'export const globals = [window, process]'
    })
    expect(diagnostics['src/worker/example.tsx']).toEqual([])
    expect(diagnostics['src/worker/mixed.tsx']).toEqual([])
    expect(diagnostics['src/worker/globals.ts'].join('\n')).toContain("Cannot find name 'window'")
    expect(diagnostics['src/worker/globals.ts'].join('\n')).toContain("Cannot find name 'process'")
  })

  it('enforces standalone server boundaries (no host aliases or DOM globals)', () => {
    const diagnostics = diagnoseProbes('tsconfig.server.json', {
      'src/server/__probe_main__.ts': "import { app } from '@main/core/application'\nexport const x = app\n",
      'src/server/__probe_renderer__.ts': "import { store } from '@renderer/store'\nexport const x = store\n",
      'src/server/__probe_host__.ts':
        "import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'\nexport const x = PluginScopeProvider\n",
      'src/server/__probe_dom__.ts': 'export const url = window.location.href\n',
      'src/server/__probe_node__.ts': 'export const cwd = process.cwd()\n'
    })

    expect(diagnostics['src/server/__probe_main__.ts'].join('\n')).toContain('@main/core/application')
    expect(diagnostics['src/server/__probe_renderer__.ts'].join('\n')).toContain('@renderer/store')
    expect(diagnostics['src/server/__probe_host__.ts'].join('\n')).toContain('@cherrystudio/plugin-sdk/host')
    expect(diagnostics['src/server/__probe_dom__.ts'].join('\n')).toMatch(/Cannot find name 'window'/)
    expect(diagnostics['src/server/__probe_node__.ts']).toEqual([])
  })

  it('enforces standalone UI boundaries (no host aliases or Node globals)', () => {
    const diagnostics = diagnoseProbes('tsconfig.ui.json', {
      'src/ui/__probe_main__.tsx': "import { app } from '@main/core/application'\nexport const x = app\n",
      'src/ui/__probe_renderer__.tsx': "import { store } from '@renderer/store'\nexport const x = store\n",
      'src/ui/__probe_host__.tsx':
        "import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'\nexport const x = PluginScopeProvider\n",
      'src/ui/__probe_node__.tsx': 'export const cwd = process.cwd()\n',
      'src/ui/__probe_dom__.tsx': 'export const url = window.location.href\n'
    })

    expect(diagnostics['src/ui/__probe_main__.tsx'].join('\n')).toContain('@main/core/application')
    expect(diagnostics['src/ui/__probe_renderer__.tsx'].join('\n')).toContain('@renderer/store')
    expect(diagnostics['src/ui/__probe_host__.tsx'].join('\n')).toContain('@cherrystudio/plugin-sdk/host')
    expect(diagnostics['src/ui/__probe_node__.tsx'].join('\n')).toMatch(/Cannot find name 'process'/)
    expect(diagnostics['src/ui/__probe_dom__.tsx']).toEqual([])
  })
})
