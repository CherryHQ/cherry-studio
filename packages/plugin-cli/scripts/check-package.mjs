import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'

import { replayRelease } from './replay-release.mjs'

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
  return execFileSync('pnpm', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' })
}

function install(cwd) {
  const overrides = packages.map((name) => `  '@cherrystudio/${name}': 'file:../${name}.tgz'`)
  writeFileSync(join(cwd, 'pnpm-workspace.yaml'), ['overrides:', ...overrides, ''].join('\n'))
  console.log(pnpm(cwd, 'install', '--ignore-scripts', '--prefer-offline', '--no-frozen-lockfile'))
}

function versionProject(cwd) {
  const history = readFileSync(join(cwd, 'CHANGELOG.md'), 'utf8')
  const changeset = join(cwd, '.changeset', 'test.md')
  const note = '---\n"alice.notes": minor\n---\n\n## en\n\nShow recent notes.\n'
  writeFileSync(changeset, note)
  const run = () => pnpm(cwd, 'run', 'version:plugin')
  assert.throws(run, /requires release notes/)
  assert.equal(readFileSync(join(cwd, 'CHANGELOG.md'), 'utf8'), history)
  assert.equal(readFileSync(changeset, 'utf8'), note)
  writeFileSync(changeset, note + '\n## zh\n\n显示最近的笔记。\n')
  run()
  assert.equal(existsSync(changeset), false)
  for (const file of ['package.json', 'plugin.json']) {
    assert.equal(JSON.parse(readFileSync(join(cwd, file), 'utf8')).version, '1.1.0')
  }
  assert.match(readFileSync(join(cwd, 'CHANGELOG.md'), 'utf8'), /## 1\.1\.0\n\nShow recent notes\.\n\n## 1\.0\.0/)
  assert.match(readFileSync(join(cwd, 'CHANGELOG.zh.md'), 'utf8'), /## 1\.1\.0\n\n显示最近的笔记。\n\n## 1\.0\.0/)
}

async function watch(cwd) {
  const source = join(cwd, 'src/summary.tsx')
  const bundle = join(cwd, 'dist/com.cherryai.studio/workers/summary.mjs')
  rmSync(join(cwd, 'dist'), { recursive: true })
  const child = spawn(process.execPath, ['node_modules/@cherrystudio/plugin-cli/dist/cli.mjs', 'build', '--watch'], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const closed = once(child, 'close')
  const timeout = setTimeout(() => child.kill(), 30_000)
  try {
    // Vite writes the Worker before it finishes registering the first build's watch files.
    let edited = false
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.includes('built in ')) continue
      const output = readFileSync(bundle, 'utf8')
      if (edited) {
        assert.match(output, /Rebuilt locally/)
        return
      }
      assert.match(output, /Compact/)
      edited = true
      writeFileSync(source, readFileSync(source, 'utf8').replace("'Compact'", "'Rebuilt locally'"))
    }
    throw new Error('The Worker watch build did not finish')
  } finally {
    clearTimeout(timeout)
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
    pnpm(
      tool,
      'exec',
      'cherry-plugin',
      'init',
      cwd,
      '--name',
      name,
      ...(full ? ['--worker', '--page', '--changesets'] : [])
    )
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
      const previous = join(sandbox, 'previous.json')
      writeFileSync(previous, readFileSync(join(cwd, 'plugin.json')))
      assert.throws(() => cli('publish', path, '--dry-run', '--previous', previous), /increase/)
      versionProject(cwd)
      pnpm(cwd, 'run', 'build')
      replayRelease(cwd, sandbox, env)
    }
    console.log(`Verified ${archive.package}@${archive.version} from packed tools`)
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}
