import path from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const PLUGIN_ROOT = path.resolve(__dirname, '../../..')

function loadProject(tsconfigFilename: string) {
  const configPath = path.join(PLUGIN_ROOT, tsconfigFilename)
  const raw = ts.readConfigFile(configPath, ts.sys.readFile)
  if (raw.error) {
    throw new Error(ts.flattenDiagnosticMessageText(raw.error.messageText, '\n'))
  }
  const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, PLUGIN_ROOT)
  if (parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'))
  }
  return parsed
}

function diagnoseWithProbe(
  parsed: ts.ParsedCommandLine,
  probePath: string,
  probeSource: string,
  previousProgram?: ts.Program
): { program: ts.Program; messages: string[] } {
  const normalizedProbe = path.resolve(probePath)
  const host = ts.createCompilerHost(parsed.options)
  const baseFileExists = host.fileExists.bind(host)
  const baseReadFile = host.readFile.bind(host)
  const baseGetSourceFile = host.getSourceFile.bind(host)

  host.fileExists = (fileName) => path.resolve(fileName) === normalizedProbe || baseFileExists(fileName)
  host.readFile = (fileName) => (path.resolve(fileName) === normalizedProbe ? probeSource : baseReadFile(fileName))
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    if (path.resolve(fileName) === normalizedProbe) {
      return ts.createSourceFile(fileName, probeSource, languageVersion)
    }
    return baseGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
  }

  const program = ts.createProgram([...parsed.fileNames, normalizedProbe], parsed.options, host, previousProgram)
  const probeFile = program.getSourceFile(normalizedProbe)
  const diagnostics = ts.getPreEmitDiagnostics(program, probeFile)
  return {
    program,
    messages: diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
  }
}

describe('plugin-vcs TypeScript module boundaries', () => {
  it('enforces standalone server boundaries (no host aliases or DOM globals)', () => {
    const parsed = loadProject('tsconfig.server.json')
    const baseProgram = ts.createProgram(parsed.fileNames, parsed.options)
    expect(
      ts.getPreEmitDiagnostics(baseProgram).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
    ).toEqual([])

    const probePath = path.join(PLUGIN_ROOT, 'src/server/__boundary_probe__.ts')

    const hostMain = diagnoseWithProbe(
      parsed,
      probePath,
      "import { app } from '@main/core/application'\nexport const x = app\n",
      baseProgram
    )
    expect(hostMain.messages.join('\n')).toContain('@main/core/application')

    const hostRenderer = diagnoseWithProbe(
      parsed,
      probePath,
      "import { store } from '@renderer/store'\nexport const x = store\n",
      hostMain.program
    )
    expect(hostRenderer.messages.join('\n')).toContain('@renderer/store')

    const domGlobal = diagnoseWithProbe(
      parsed,
      probePath,
      'export const url = window.location.href\n',
      hostRenderer.program
    )
    expect(domGlobal.messages.join('\n')).toMatch(/Cannot find name 'window'/)
  })

  it('enforces standalone UI boundaries (no host aliases or Node globals)', () => {
    const parsed = loadProject('tsconfig.ui.json')
    const baseProgram = ts.createProgram(parsed.fileNames, parsed.options)
    expect(
      ts.getPreEmitDiagnostics(baseProgram).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
    ).toEqual([])

    const probePath = path.join(PLUGIN_ROOT, 'src/ui/__boundary_probe__.tsx')

    const hostMain = diagnoseWithProbe(
      parsed,
      probePath,
      "import { app } from '@main/core/application'\nexport const x = app\n",
      baseProgram
    )
    expect(hostMain.messages.join('\n')).toContain('@main/core/application')

    const hostRenderer = diagnoseWithProbe(
      parsed,
      probePath,
      "import { store } from '@renderer/store'\nexport const x = store\n",
      hostMain.program
    )
    expect(hostRenderer.messages.join('\n')).toContain('@renderer/store')

    const nodeGlobal = diagnoseWithProbe(parsed, probePath, 'export const cwd = process.cwd()\n', hostRenderer.program)
    expect(nodeGlobal.messages.join('\n')).toMatch(/Cannot find name 'process'/)
  })
})
