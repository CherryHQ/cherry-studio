import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createFileSystemLayer } from '@typescript/native/fs'
import { API, formatDiagnostics } from '@typescript/native/sync'
import { describe, expect, it } from 'vitest'

const PKG = join(dirname(fileURLToPath(import.meta.url)), '../..')
const PROBE = join(PKG, 'src/behavior/core/__probe__.ts')

function diagnose(code: string): string[] {
  using api = new API()
  const { options, errors } = api.parseConfigFile(join(PKG, 'tsconfig.core.json'))
  using snapshot = api.createSnapshot({
    fileSystem: createFileSystemLayer([[PROBE, code]]),
    createPrograms: [{ rootFiles: [PROBE], compilerOptions: options }]
  })
  const program = snapshot.operation.createdPrograms[0]
  const diagnostics = [
    ...errors,
    ...program.getGlobalDiagnostics(),
    ...program.getProgramDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics()
  ]
  return diagnostics.map((diagnostic) => formatDiagnostics([diagnostic], api))
}

describe('core tsconfig', () => {
  // Catches the core config inheriting Node or DOM ambient types (e.g. `types: ["node"]` from the base config), which
  // would let core compile against host globals that lint only checks in value positions.
  it.each([
    ['process', 'export const home = process.env.HOME'],
    ['setTimeout', 'export const later = (f: () => void) => setTimeout(f, 1)'],
    ['AbortSignal', 'export type Cancel = AbortSignal'],
    ['TextEncoder', 'export const bytes = new TextEncoder().encode("x")']
  ])('has no %s', (name, code) => {
    expect(diagnose(code).some((m) => m.includes(`Cannot find name '${name}'`))).toBe(true)
  })

  // Catches a broken core config (bad extends, missing lib) that would make the checks above pass for the wrong reason.
  it('compiles plain ES code', () => {
    expect(diagnose('export const total: number = [1, 2, 3].reduce((sum, n) => sum + n, 0)')).toEqual([])
  })
})
