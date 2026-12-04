import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const mainRoot = fileURLToPath(new URL('../../..', import.meta.url))
const registryPath = join(mainRoot, 'core/application/serviceRegistry.ts')

function listTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === '__mocks__' || entry.name === 'node_modules') continue
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      listTsFiles(fullPath, out)
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.spec.ts')) {
      out.push(fullPath)
    }
  }
  return out
}

describe('serviceRegistry completeness', () => {
  it('registers every concrete @Injectable service under src/main in serviceRegistry.ts', () => {
    const registrySource = readFileSync(registryPath, 'utf8')
    const unregistered: string[] = []

    for (const filePath of listTsFiles(mainRoot)) {
      const source = readFileSync(filePath, 'utf8')
      for (const match of source.matchAll(/@Injectable\(['"]([^'"]+)['"]\)/g)) {
        const tail = source.slice(match.index + match[0].length, match.index + match[0].length + 300)
        const classMatch = tail.match(/export\s+(abstract\s+)?class\s+(\w+)/)
        if (!classMatch || classMatch[1]) continue
        const className = classMatch[2]
        if (!registrySource.includes(className)) {
          unregistered.push(`${className} (${filePath})`)
        }
      }
    }

    expect(unregistered).toEqual([])
  })
})
