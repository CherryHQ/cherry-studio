import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { beforeAll, expect, it, onTestFinished } from 'vitest'

import { initProject } from '../src/init'

const windows = process.platform === 'win32'
const workspace = resolve(import.meta.dirname, '../../..')
const cli = join(workspace, 'packages/plugin-cli/dist/cli.mjs')
const files = ['package.json', 'plugin.json', 'CHANGELOG.md', 'CHANGELOG.zh.md', '.changeset/pending.md']
const summary = '## en\n\nShow recent notes.\n\n## zh\n\n显示最近的笔记。\n'

beforeAll(() => {
  const args = ['--filter', '@cherrystudio/plugin-cli', 'build']
  execFileSync(windows ? 'cmd.exe' : 'pnpm', windows ? ['/d', '/s', '/c', 'pnpm', ...args] : args, {
    cwd: workspace,
    stdio: 'pipe'
  })
}, 30_000)

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cherry-version-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  initProject(root, { name: 'alice.notes', changesets: true })
  const modules = join(root, 'node_modules')
  mkdirSync(join(modules, '@cherrystudio'), { recursive: true })
  mkdirSync(join(modules, '.bin'))
  symlinkSync(join(workspace, 'packages/plugin-cli'), join(modules, '@cherrystudio/plugin-cli'), 'junction')
  for (const name of ['@changesets', 'mdast-util-from-markdown']) {
    symlinkSync(join(workspace, 'node_modules', name), join(modules, name), 'junction')
  }
  if (windows) {
    writeFileSync(join(modules, '.bin/cherry-plugin.cmd'), '@node "%~dp0../@cherrystudio/plugin-cli/dist/cli.mjs" %*')
  } else {
    symlinkSync(cli, join(modules, '.bin/cherry-plugin'))
  }
  const read = (file: string) => readFileSync(join(root, file), 'utf8')
  const write = (file: string, text: string) => writeFileSync(join(root, file), text)
  write('.changeset/pending.md', `---\n"alice.notes": minor\n---\n\n${summary}`)
  const run = (...args: string[]) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' })
  const version = () =>
    spawnSync(
      windows ? 'cmd.exe' : 'pnpm',
      windows ? ['/d', '/s', '/c', 'pnpm', 'run', 'version:plugin'] : ['run', 'version:plugin'],
      { cwd: root, encoding: 'utf8' }
    )
  const snapshot = () =>
    Object.fromEntries(files.map((file) => [file, existsSync(join(root, file)) ? read(file) : null]))
  return { root, read, write, run, version, snapshot }
}

it.each(['', ' ', '  ', '   '])('versions valid Markdown headings indented by %j spaces', (indent) => {
  const project = fixture()
  for (const file of ['CHANGELOG.md', 'CHANGELOG.zh.md']) {
    project.write(file, project.read(file).replace('## 1.0.0', `${indent}## 1.0.0`))
  }
  expect(project.run(cli, 'validate', '.').status).toBe(0)
  const result = project.version()
  expect(result.status, result.stderr + result.stdout).toBe(0)
  for (const file of ['package.json', 'plugin.json']) expect(JSON.parse(project.read(file)).version).toBe('1.1.0')
  expect(project.read('CHANGELOG.md')).toContain(`## 1.1.0\n\nShow recent notes.\n\n${indent}## 1.0.0`)
  expect(project.read('CHANGELOG.zh.md')).toContain(`## 1.1.0\n\n显示最近的笔记。\n\n${indent}## 1.0.0`)
  expect(existsSync(join(project.root, '.changeset/pending.md'))).toBe(false)
  expect(project.run(cli, 'validate', '.').status).toBe(0)
})

it.each(['```md', '~~~md'])('ignores heading examples inside %s fences', (fence) => {
  const project = fixture()
  const example = `${fence}\n## 9.9.9\n${fence.slice(0, 3)}\n\n`
  for (const file of ['CHANGELOG.md', 'CHANGELOG.zh.md']) {
    project.write(file, project.read(file).replace('## 1.0.0', example + '## 1.0.0'))
  }
  expect(project.run(cli, 'validate', '.').status).toBe(0)
  expect(project.version().status).toBe(0)
  expect(project.read('CHANGELOG.md')).toContain(example + '## 1.1.0\n\nShow recent notes.\n\n## 1.0.0')
  expect(project.read('CHANGELOG.zh.md')).toContain(example + '## 1.1.0\n\n显示最近的笔记。\n\n## 1.0.0')
  expect(project.run(cli, 'validate', '.').status).toBe(0)
})

it('keeps every original file and pending note when the second changelog has no release heading', () => {
  const project = fixture()
  project.write('CHANGELOG.zh.md', '# 版本历史\n\n暂无版本。\n')
  const before = project.snapshot()
  expect(project.run('.changeset/version-plugin.mjs').status).not.toBe(0)
  expect(project.snapshot()).toEqual(before)
})

it('keeps every original file and pending note when the proposed release fails validation', () => {
  const project = fixture()
  project.write(
    '.changeset/pending.md',
    '---\n"alice.notes": minor\n---\n\n## en\n\n```js\n42\n```\n\n## zh\n\n说明。\n'
  )
  const before = project.snapshot()
  expect(project.version().status).not.toBe(0)
  expect(project.snapshot()).toEqual(before)
})

it.each(['staging', 'commit'])('preserves all files when the second changelog fails during %s', (phase) => {
  const project = fixture()
  project.write(
    'fail-write.mjs',
    `import fs from 'node:fs'; import { basename, dirname, resolve } from 'node:path'; import { syncBuiltinESMExports } from 'node:module';
const operation = ${JSON.stringify(phase === 'staging' ? 'writeFileSync' : 'renameSync')};
const original = fs[operation]; let failed = false;
fs[operation] = (...args) => {
  const destination = resolve(String(args[operation === 'writeFileSync' ? 0 : 1]));
  const target = operation === 'writeFileSync'
    ? basename(dirname(destination)).startsWith('.cherry-version-') && basename(destination) === 'CHANGELOG.zh.md'
    : destination === resolve('CHANGELOG.zh.md');
  if (!failed && target) { failed = true; throw Error('Injected changelog write failure'); }
  return original(...args);
}; syncBuiltinESMExports();`
  )
  const before = project.snapshot()
  const result = project.run('--import', './fail-write.mjs', '.changeset/version-plugin.mjs')
  expect(result.stderr).toContain('Injected changelog write failure')
  expect(result.status).not.toBe(0)
  expect(project.snapshot()).toEqual(before)
})

it.each([
  'mismatched versions',
  'another plugin',
  'invalid release type',
  'missing Chinese notes',
  'reversed languages'
])('preserves files when rejecting %s', (scenario) => {
  const project = fixture()
  if (scenario === 'mismatched versions') {
    project.write('package.json', project.read('package.json').replace('"version": "1.0.0"', '"version": "1.0.1"'))
  } else {
    const note = project.read('.changeset/pending.md')
    project.write(
      '.changeset/pending.md',
      scenario === 'another plugin'
        ? note.replace('alice.notes', 'bob.notes')
        : scenario === 'invalid release type'
          ? note.replace('minor', 'none')
          : scenario === 'missing Chinese notes'
            ? note.slice(0, note.indexOf('## zh'))
            : note.replace(summary, '## zh\n\n说明。\n\n## en\n\nNotes.\n')
    )
  }
  const before = project.snapshot()
  expect(project.run('.changeset/version-plugin.mjs').status).not.toBe(0)
  expect(project.snapshot()).toEqual(before)
})

it.each([
  ['patch', '1.0.1'],
  ['major', '2.0.0']
])('keeps Changesets %s version selection', (type, version) => {
  const project = fixture()
  project.write('.changeset/pending.md', project.read('.changeset/pending.md').replace('minor', type))
  const result = project.version()
  expect(result.status, result.stderr + result.stdout).toBe(0)
  for (const file of ['package.json', 'plugin.json']) expect(JSON.parse(project.read(file)).version).toBe(version)
  expect(project.run(cli, 'validate', '.').status).toBe(0)
})
