import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { afterAll, describe, expect, it } from 'vitest'

// The skill ships zero-dependency scripts; import them directly by path.
const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.agents/skills/cherry-miniapp')
const { validateApp } = await import(path.join(SKILL_DIR, 'scripts/validate.mjs'))
const { packageApp } = await import(path.join(SKILL_DIR, 'scripts/package.mjs'))

const execFileAsync = promisify(execFile)

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-miniapp-skill-'))
  tempDirs.push(dir)
  return dir
}

afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function copyTemplate(): Promise<string> {
  const dir = await makeTempDir()
  await fs.cp(path.join(SKILL_DIR, 'assets/template'), dir, { recursive: true })
  return dir
}

describe('cherry-miniapp skill', () => {
  it('is well-formed and listed as public', async () => {
    const skill = await fs.readFile(path.join(SKILL_DIR, 'SKILL.md'), 'utf8')
    expect(skill).toMatch(/^---\nname: cherry-miniapp\ndescription: .+\n---/)
    const publicSkills = await fs.readFile(path.resolve(SKILL_DIR, '../public-skills.txt'), 'utf8')
    expect(publicSkills.split('\n').map((line) => line.trim())).toContain('cherry-miniapp')
  })

  it('ships a cherry.d.ts identical to the docs reference', async () => {
    const [shipped, reference] = await Promise.all([
      fs.readFile(path.join(SKILL_DIR, 'assets/cherry.d.ts'), 'utf8'),
      fs.readFile(path.resolve(SKILL_DIR, '../../../docs/dev/references/mini-app/cherry.d.ts'), 'utf8')
    ])
    expect(shipped).toBe(reference)
  })

  it('validates its own template', async () => {
    const result = await validateApp(path.join(SKILL_DIR, 'assets/template'))
    expect(result).toEqual({ ok: true, issues: [] })
  })

  it('rejects an invalid manifest', async () => {
    const dir = await copyTemplate()
    const manifestPath = path.join(dir, 'manifest.json')
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
    manifest.id = 'CON.example.app'
    manifest.version = 'not-semver'
    delete manifest.description
    await fs.writeFile(manifestPath, JSON.stringify(manifest))

    const result = await validateApp(dir)
    expect(result.ok).toBe(false)
    expect(result.issues.join('\n')).toMatch(/id:/)
    expect(result.issues.join('\n')).toMatch(/version: must be valid semver/)
    expect(result.issues.join('\n')).toMatch(/description:/)
  })

  it('rejects an icon whose digest does not match its bytes', async () => {
    const dir = await copyTemplate()
    await fs.writeFile(path.join(dir, 'icon.png'), 'bytes that do not match the declared digest')
    const result = await validateApp(dir)
    expect(result.ok).toBe(false)
    expect(result.issues.join('\n')).toMatch(/icon\.sha256: does not match/)
  })

  it('rejects assets that reference a development server', async () => {
    const dir = await copyTemplate()
    await fs.writeFile(path.join(dir, 'dev.js'), "fetch('http://localhost:5173/api').then(() => {})")
    const result = await validateApp(dir)
    expect(result.ok).toBe(false)
    expect(result.issues.join('\n')).toMatch(/dev\.js: references a development server/)
  })

  it('rejects network hosts without a network permission and vice versa', async () => {
    const dir = await copyTemplate()
    const manifestPath = path.join(dir, 'manifest.json')
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
    manifest.network = ['api.example.com']
    await fs.writeFile(manifestPath, JSON.stringify(manifest))
    expect((await validateApp(dir)).issues.join('\n')).toMatch(/no `network\.\*` permission/)

    manifest.permissions = [...manifest.permissions, 'network.fetch']
    manifest.network = []
    await fs.writeFile(manifestPath, JSON.stringify(manifest))
    expect((await validateApp(dir)).issues.join('\n')).toMatch(/no hosts to use it on/)
  })

  it('packages deterministically with a matching SHA-256 and size', async () => {
    const dir = await copyTemplate()
    const first = path.join(await makeTempDir(), 'one.miniapp')
    const second = path.join(await makeTempDir(), 'two.miniapp')

    const a = await packageApp(dir, first)
    const b = await packageApp(dir, second)

    expect(a.sha256).toBe(b.sha256)
    expect(a.sizeBytes).toBe(b.sizeBytes)
    const bytes = await fs.readFile(first)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(a.sha256)
    expect(bytes.length).toBe(a.sizeBytes)
    expect(a.entries).toBe(3)
    // ZIP local file header magic, and the manifest lands at the archive root.
    expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    expect(bytes.includes(Buffer.from('manifest.json'))).toBe(true)
  })

  it('scans text assets over 1 MiB for development-server references (AC2)', async () => {
    const dir = await copyTemplate()
    // A bundle too big for the old size cap: exactly the smuggle the cap allowed.
    const big = `const api = 'http://localhost:5173/api';
export const pad = '${'x'.repeat(1024 * 1024)}';
`
    await fs.writeFile(path.join(dir, 'bundle.js'), big)
    expect((await validateApp(dir)).issues.join('\n')).toMatch(/references a development server/)

    const clean = await copyTemplate()
    await fs.writeFile(
      path.join(clean, 'bundle.js'),
      `export const pad = '${'y'.repeat(1024 * 1024)}';
`
    )
    expect((await validateApp(clean)).ok).toBe(true)
  })

  it('runs as a CLI from a directory with spaces (Windows-style entry paths)', async () => {
    // The scripts ship inside the skill; the user runs them from wherever the
    // skill landed, spaces included. argv[1] is a raw path there, so the entry
    // guard must normalize it — a skipped guard exits 0 while doing NOTHING.
    const spaced = path.join(await makeTempDir(), 'skill dir with spaces', 'scripts')
    await fs.mkdir(spaced, { recursive: true })
    await Promise.all(
      ['validate.mjs', 'package.mjs'].map((name) =>
        fs.copyFile(path.join(SKILL_DIR, 'scripts', name), path.join(spaced, name))
      )
    )
    const appDir = await copyTemplate()

    const validated = await execFileAsync(process.execPath, [path.join(spaced, 'validate.mjs'), appDir])
    expect(JSON.parse(validated.stdout)).toMatchObject({ ok: true })

    const out = path.join(await makeTempDir(), 'cli packed.miniapp')
    const packed = await execFileAsync(process.execPath, [path.join(spaced, 'package.mjs'), appDir, out])
    const printed = JSON.parse(packed.stdout)
    expect(printed.ok).toBe(true)
    const bytes = await fs.readFile(out)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(printed.sha256)
  })

  it('runs as a CLI through a symlinked skill path', async () => {
    // Cherry mirrors the skill at .claude/skills/cherry-miniapp. Node reports the
    // resolved module path in import.meta.url while argv keeps the symlink, so the
    // entry guard has to resolve argv too or the command silently exits 0 and does
    // nothing. macOS temp dirs (/var -> /private/var) hit the same defect.
    const root = await makeTempDir()
    const real = path.join(root, 'real-skill')
    await fs.cp(SKILL_DIR, real, { recursive: true })
    const linked = path.join(root, 'linked-skill')
    await fs.symlink(real, linked, 'dir')

    const appDir = await copyTemplate()
    const validated = await execFileAsync(process.execPath, [path.join(linked, 'scripts/validate.mjs'), appDir])
    expect(JSON.parse(validated.stdout)).toMatchObject({ ok: true })

    const out = path.join(await makeTempDir(), 'linked.miniapp')
    const packed = await execFileAsync(process.execPath, [path.join(linked, 'scripts/package.mjs'), appDir, out])
    const printed = JSON.parse(packed.stdout)
    expect(printed.ok).toBe(true)
    expect(
      createHash('sha256')
        .update(await fs.readFile(out))
        .digest('hex')
    ).toBe(printed.sha256)

    // An invalid app must still fail loudly through the symlinked entry, not exit 0.
    const broken = await copyTemplate()
    await fs.rm(path.join(broken, 'manifest.json'))
    await expect(
      execFileAsync(process.execPath, [path.join(linked, 'scripts/validate.mjs'), broken])
    ).rejects.toMatchObject({ code: 1 })
  })

  it('refuses a top-level __cherry entry but packages a nested one', async () => {
    // The host reserves the top-level '__cherry' directory: the installer rejects it and the runtime
    // routes that prefix to host assets. A nested '__cherry' is ordinary content and must package.
    const reserved = await copyTemplate()
    await fs.mkdir(path.join(reserved, '__cherry'), { recursive: true })
    await fs.writeFile(path.join(reserved, '__cherry', 'theme.css'), 'body {}')
    await expect(packageApp(reserved, path.join(await makeTempDir(), 'reserved.miniapp'))).rejects.toThrow(
      /reserved '__cherry'/
    )

    const nested = await copyTemplate()
    await fs.mkdir(path.join(nested, 'sub', '__cherry'), { recursive: true })
    await fs.writeFile(path.join(nested, 'sub', '__cherry', 'theme.css'), 'body {}')
    const out = path.join(await makeTempDir(), 'nested.miniapp')
    const packed = await packageApp(nested, out)
    expect(packed.ok).toBe(true)
    expect((await fs.readFile(out)).includes(Buffer.from('sub/__cherry/theme.css'))).toBe(true)
  })

  it('refuses to package an invalid app', async () => {
    const dir = await copyTemplate()
    await fs.rm(path.join(dir, 'manifest.json'))
    await expect(packageApp(dir, path.join(await makeTempDir(), 'bad.miniapp'))).rejects.toThrow(/Validation failed/)
  })
})
