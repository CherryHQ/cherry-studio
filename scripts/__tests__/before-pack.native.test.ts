import { execFileSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { expect, it } from 'vitest'

import { stripMacMiseSymbols } from '../packaging/before-pack'

it.skipIf(process.platform !== 'darwin')(
  'strips a runnable mise copy without modifying the hard-linked source',
  { tags: ['native/macos'] },
  () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'cherry-strip-mise-'))
    const cachedBinary = path.join(directory, 'cached-mise')
    const bundledBinary = path.join(directory, 'resources', 'binaries', `darwin-${process.arch}`, 'mise')
    try {
      mkdirSync(path.dirname(bundledBinary), { recursive: true })
      execFileSync('xcrun', ['clang', '-O0', '-x', 'c', '-o', cachedBinary, '-'], {
        input: `
          #include <stdio.h>
          static void report_version(void) { puts("mise fixture"); }
          int main(void) {
            report_version();
            return 0;
          }
        `
      })
      const original = readFileSync(cachedBinary)
      expect(execFileSync('nm', ['-j', cachedBinary], { encoding: 'utf8' })).toContain('_report_version')
      linkSync(cachedBinary, bundledBinary)

      stripMacMiseSymbols(directory, process.arch)

      expect(readFileSync(cachedBinary).equals(original)).toBe(true)
      expect(execFileSync('nm', ['-j', bundledBinary], { encoding: 'utf8' })).not.toContain('_report_version')
      execFileSync('codesign', ['--verify', '--strict', bundledBinary])
      expect(execFileSync(bundledBinary, { encoding: 'utf8' }).trim()).toBe('mise fixture')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
)
