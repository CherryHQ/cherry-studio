// @vitest-environment node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const TOOLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function collectProductionFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === '__mocks__' || entry.name === 'node_modules') {
      continue
    }
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectProductionFiles(fullPath))
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      results.push(fullPath)
    }
  }
  return results
}

function toPosixRelative(filePath: string): string {
  return path.relative(TOOLS_DIR, filePath).split(path.sep).join('/')
}

describe('tool-render architectural boundaries (AC10)', () => {
  const productionFiles = collectProductionFiles(TOOLS_DIR)

  it('isolates readCherryCallMeta and readCachedCherryCallMeta behind model boundaries', () => {
    const importers = productionFiles
      .filter((filePath) => /\b(readCherryCallMeta|readCachedCherryCallMeta)\b/.test(fs.readFileSync(filePath, 'utf8')))
      .map(toPosixRelative)

    expect(importers).toEqual(['model/cherryMetaCache.ts', 'model/projectToolCall.ts'])
  })

  it('isolates CallToolResultSchema behind model/normalizeToolOutput.ts', () => {
    const importers = productionFiles
      .filter((filePath) => /\bCallToolResultSchema\b/.test(fs.readFileSync(filePath, 'utf8')))
      .map(toPosixRelative)

    expect(importers).toEqual(['model/normalizeToolOutput.ts'])
  })

  it('keeps heavy CodeViewer, AgentFileDiffRenderer, TerminalOutput, and ToolAudioBlock behind dynamic lazy imports', () => {
    const staticImportRe =
      /^\s*import\b[^;\n]*\bfrom\s+['"](?:@renderer\/components\/CodeViewer|(?:\.\.?\/)+(?:agent\/)?(?:AgentFileDiffRenderer|TerminalOutput|ToolAudioBlock|MessageChannelConfigTool|AgentExecutionTimeline))['"]/m
    const offenders = productionFiles
      .filter((filePath) => staticImportRe.test(fs.readFileSync(filePath, 'utf8')))
      .map(toPosixRelative)
      .filter(
        (relPath) => relPath !== 'agent/LazyTerminalOutput.tsx' && relPath !== 'agent/MessageChannelConfigTool.tsx'
      )

    expect(offenders).toEqual([])
  })

  it('removes the closed tools/agent/index.ts barrel', () => {
    expect(fs.existsSync(path.join(TOOLS_DIR, 'agent', 'index.ts'))).toBe(false)
  })

  it('forbids legacy v1.x ToolResponse and disclosure symbols', () => {
    const legacySymbolRe =
      /\b(?:NormalToolResponse|McpToolResponse|ToolResponseLike|buildToolResponseFromPart|toLegacyToolResponse|useToolResponsePreview|AgentToolDisclosure|ToolDisclosure)\b/
    const offenders = productionFiles
      .filter((filePath) => legacySymbolRe.test(fs.readFileSync(filePath, 'utf8')))
      .map(toPosixRelative)

    expect(offenders).toEqual([])
  })
})
