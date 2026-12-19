import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { packageDirectory, verifyPackage } from './package'
import { generateSchemas } from './schemas'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'official-plugin-'))
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }))
  const build = join(dir, 'build')
  const out = join(dir, 'out')
  const root = join(build, 'com.cherryai.studio')
  mkdirSync(join(root, 'ui'), { recursive: true })
  mkdirSync(join(root, 'server'))
  writeFileSync(join(build, 'plugin.json'), generateSchemas().get('examples/github.json')!)
  for (const part of ['server', 'ui'])
    writeFileSync(join(root, part, 'index.mjs'), 'throw new Error("unexpected module execution")')
  return { build, out, root }
}

describe('package directory', () => {
  it('returns a verified inventory, preserves existing releases and rejects a changed digest', () => {
    const { build, out, root } = fixture()
    const packed = packageDirectory(build, out)
    const filename = 'cherry.github-1.0.0.cherry'
    expect(packed.path).toBe(join(out, filename))
    const data = readFileSync(packed.path)
    const digest = createHash('sha256').update(data).digest('hex')
    expect(verifyPackage(packed.path, digest)).toEqual({
      fileName: filename,
      sha256: packed.sha256,
      inventory: packed.inventory
    })
    expect(() => verifyPackage(packed.path, '0'.repeat(64))).toThrow('SHA-256 mismatch')
    writeFileSync(join(root, 'ui', 'index.mjs'), 'export default 0')
    expect(() => packageDirectory(build, out)).toThrow('EEXIST')
    expect(readFileSync(packed.path)).toEqual(data)
  })

  it('rejects a linked build directory before writing any package', () => {
    const { build, out, root } = fixture()
    const ui = join(root, 'ui')
    rmSync(ui, { recursive: true })
    symlinkSync(join(root, 'server'), ui, 'junction')
    expect(() => packageDirectory(build, out)).toThrow('regular file')
    expect(existsSync(out)).toBe(false)
  })
})
