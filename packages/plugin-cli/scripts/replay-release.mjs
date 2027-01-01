import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { parse } from 'yaml'

/** Replay the generated shell steps with an isolated PATH containing only Node and a recording npm. */
export function replayRelease(cwd, sandbox, env) {
  const { jobs } = parse(readFileSync(join(cwd, '.github/workflows/release.yml'), 'utf8'))
  const pack = jobs.build.steps.find((step) => step.id === 'pack')
  const publish = jobs.publish.steps.at(-1)
  const output = join(sandbox, 'output')
  function execute(step, environment) {
    return execFileSync('/bin/bash', ['-eo', 'pipefail', '-c', step.run], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      env: environment
    })
  }
  execute(pack, { ...env, RUNNER_TEMP: sandbox, GITHUB_OUTPUT: output, GITHUB_RUN_ATTEMPT: '1' })
  const values = readFileSync(output, 'utf8')
  const bin = join(sandbox, 'bin')
  const archive = join(sandbox, 'verified/plugin.tgz')
  const received = join(sandbox, 'received.tgz')
  mkdirSync(bin)
  mkdirSync(join(sandbox, 'verified'))
  copyFileSync(join(sandbox, 'plugin.tgz'), archive)
  symlinkSync(process.execPath, join(bin, 'node'))
  writeFileSync(
    join(bin, 'npm'),
    `#!/bin/sh
set -euC
test "$1" = publish
/bin/cat "$2" > "$RUNNER_TEMP/received.tgz"
`,
    { mode: 0o755 }
  )
  const probe = join(sandbox, 'registry.mjs')
  writeFileSync(
    probe,
    `globalThis.fetch = async url => {
    if (url !== 'https://registry.npmjs.org/@alice%2fcherry-plugin-notes/1.1.0') throw Error(url)
    return new Response(null,{status:404})
  }`
  )
  const runner = {
    PATH: bin,
    RUNNER_TEMP: sandbox,
    GITHUB_RUN_ATTEMPT: '1',
    NODE_OPTIONS: '--import=' + pathToFileURL(probe),
    INTEGRITY: /^integrity=(.+)$/m.exec(values)[1],
    ARTIFACT: /^artifact=(.+)$/m.exec(values)[1]
  }
  assert.throws(() => execute(publish, { ...runner, INTEGRITY: runner.INTEGRITY + 'x' }), /integrity mismatch/)
  assert.throws(() => execute(publish, { ...runner, GITHUB_RUN_ATTEMPT: '2' }), /pending/)
  assert.equal(existsSync(received), false)
  const result = JSON.parse(execute(publish, runner))
  assert.equal(result.status, 'published')
  assert.equal(result.version, '1.1.0')
  assert.deepEqual(readFileSync(received), readFileSync(archive))
  console.log(`Replayed ${result.package}@${result.version}, exact archive received by local npm stub`)
}
