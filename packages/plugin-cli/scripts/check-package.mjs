import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const workspace = resolve(import.meta.dirname, '../../..')
const sandbox = mkdtempSync(join(tmpdir(), 'cherry-plugin-consumer-'))
const tool = join(sandbox, 'tool')
const packages = ['gen-ui-protocol', 'plugin-sdk', 'plugin-cli']
const env = {
  ...process.env,
  NODE_PATH: '',
  PATH: process.env.PATH.split(delimiter)
    .filter((dir) => !dir.startsWith(workspace + sep))
    .join(delimiter)
}

function pnpm(cwd, ...args) {
  return execFileSync('pnpm', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}

function install(cwd) {
  const overrides = packages.map((name) => `  '@cherrystudio/${name}': 'file:../${name}.tgz'`)
  writeFileSync(join(cwd, 'pnpm-workspace.yaml'), ['overrides:', ...overrides, ''].join('\n'))
  console.log(pnpm(cwd, 'install', '--ignore-scripts', '--prefer-offline', '--no-frozen-lockfile'))
}

async function watch(cwd) {
  const source = join(cwd, 'src/summary.tsx')
  const bundle = join(cwd, 'dist/com.cherryai.studio/workers/summary.mjs')
  rmSync(join(cwd, 'dist'), { recursive: true })
  const child = spawn(process.execPath, ['node_modules/@cherrystudio/plugin-cli/dist/cli.mjs', 'build', '--watch'], {
    cwd,
    env,
    stdio: 'inherit'
  })
  const closed = once(child, 'close')
  async function waitFor(label) {
    const end = Date.now() + 30_000
    while (Date.now() < end && child.exitCode === null) {
      if (existsSync(bundle) && readFileSync(bundle, 'utf8').includes(label)) return
      await delay(100)
    }
    throw new Error(`Expected ${label} in the rebuilt Worker`)
  }
  try {
    await waitFor('Compact')
    writeFileSync(source, readFileSync(source, 'utf8').replace("'Compact'", "'Rebuilt locally'"))
    await waitFor('Rebuilt locally')
  } finally {
    child.kill()
    await closed
  }
}

try {
  for (const name of packages) {
    execFileSync('pnpm', ['--filter', '@cherrystudio/' + name, 'pack', '--out', join(sandbox, name + '.tgz')], {
      cwd: workspace,
      stdio: 'inherit'
    })
  }
  mkdirSync(tool)
  writeFileSync(
    join(tool, 'package.json'),
    JSON.stringify({ private: true, devDependencies: { '@cherrystudio/plugin-cli': 'file:../plugin-cli.tgz' } })
  )
  install(tool)
  for (const full of [false, true]) {
    const name = full ? 'alice.notes' : 'bob.docs'
    const cwd = join(sandbox, name)
    pnpm(tool, 'exec', 'cherry-plugin', 'init', cwd, '--name', name, ...(full ? ['--worker', '--page'] : []))
    install(cwd)
    if (full) {
      const sdk = JSON.parse(readFileSync(join(cwd, 'node_modules/@cherrystudio/plugin-sdk/package.json'), 'utf8'))
      const imports = Object.keys(sdk.exports)
        .map((key) => `import '${sdk.name}${key.slice(1)}'`)
        .join('\n')
      writeFileSync(join(cwd, 'src/exports.ts'), imports)
      execFileSync(process.execPath, ['--input-type=module', '--eval', imports], { cwd, env, stdio: 'inherit' })
    }
    pnpm(cwd, 'run', 'typecheck')
    pnpm(cwd, 'run', 'build')
    const cli = (...args) => JSON.parse(pnpm(cwd, 'exec', 'cherry-plugin', ...args))
    const project = cli('validate', '.')
    const { path, ...archive } = cli('pack', 'dist', 'plugin.tgz')
    assert.equal(archive.package, full ? '@alice/cherry-plugin-notes' : '@bob/cherry-plugin-docs')
    assert.equal(archive.pluginId, project.pluginId)
    assert.equal(archive.inventory.length, full ? 4 : 2)
    assert.deepEqual(cli('verify', path, '--integrity', archive.integrity), archive)
    const preview = cli('publish', path, '--dry-run', '--integrity', archive.integrity)
    assert.equal(preview.status, 'dry-run')
    assert.equal(preview.integrity, archive.integrity)
    if (full) {
      const dryRun = pnpm(cwd, 'run', 'release', '--dry-run')
      assert.ok(dryRun.includes(archive.integrity))
      assert.match(dryRun, /"status": "dry-run"/)
      cli('pack', 'dist', 'rebuilt.tgz')
      assert.deepEqual(readFileSync(join(cwd, path)), readFileSync(join(cwd, 'rebuilt.tgz')))
      await watch(cwd)
    }
    console.log(`Verified ${archive.package}@${archive.version} from packed tools`)
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}
