import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const vitest = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs')
const desktop = 'runtime/claudeCode/__tests__/desktopRuntime.integration'
const settings = 'runtime/claudeCode/__tests__/settingsBuilder'
const pi = 'runtime/piDurable/durableMcp'
const chat = 'tools/adapters/aiSdk/mcp/__tests__/mcpTools.execute'
const bridge = 'honors a live MCP ask'
const task = 'activates SEP-2663'
const resume = 'binds an approved continuation'
const eventMismatch = /expected .*to deeply equal/
const unauthorized = /promise resolved .* instead of rejecting/
const cases = [
  ['hook', desktop, bridge + '.*deny', 2, eventMismatch],
  ['callback', desktop, bridge + '.*deny', 2, eventMismatch],
  ['revoke', desktop, bridge + '.*revoke', 2, eventMismatch],
  ['explicit', settings, 'denies manual MCP calls without a responder', 1, /behavior: 'allow'.*behavior: 'deny'/],
  ['duplicate', settings, 'shares one approval between concurrent MCP callbacks', 2, /live-mcp.*to be undefined/],
  [
    'nested',
    'runtime/piDurable/piBehaviorHost',
    'rejects a restored answer for a different input',
    1,
    /expected 'granted' to be 'block'/
  ],
  [
    'plan',
    'runtime/piDurable/piApprovalFacts',
    'rechecks the active plan .*true',
    1,
    /expected undefined to match object .*block: true/
  ],
  ['thread', pi, task, 1, unauthorized],
  ['claudeGrant', desktop, bridge + '.*task bridge on allow', 1, unauthorized],
  ['claudeBridge', desktop, bridge + '.*deny', 2, unauthorized],
  ['audience', desktop, bridge + '.*direct bridge on allow', 1, eventMismatch],
  ['pi', pi, task, 1, /No matching approval/],
  ['input', pi, task, 1, /FAIL .*Send\(1,2\)/],
  ['chat', chat, resume + '.*allow', 1, unauthorized],
  ['chatReplay', chat, resume + '.*allow', 1, unauthorized],
  ['stale', chat, 'refuses a stale automatic call', 1, unauthorized],
  [
    'invoke',
    'tools/adapters/aiSdk/meta/__tests__/toolInvoke',
    'refuses an approval-gated tool and does not run',
    1,
    unauthorized
  ],
  [
    'exec',
    'tools/adapters/aiSdk/meta/exec/__tests__/runtime',
    'refuses an approval-gated tool and does NOT run',
    1,
    /expected (?:false|undefined) to be true/
  ],
  [
    'nativePlanShell',
    'runtime/piDurable/piApprovalFacts',
    'allows provably read-only shell commands in plan mode',
    1,
    /expected undefined to deeply equal/
  ],
  [
    'nativeAlwaysAsk',
    settings,
    'reevaluates parked Write and Bash approvals on permission mode change while keeping AskUserQuestion pending',
    1,
    /expected "vi\.fn\(\)" to be called 1 times/
  ],
  [
    'nativePathEscape',
    'runtime/acp/__tests__/acpPermissionPolicy',
    'fails closed on home-relative, URI-scheme, and whitespace-padded paths',
    1,
    /expected true to be false/
  ]
]
const dir = mkdtempSync(join(tmpdir(), 'approval-audit-'))
function run(label, files, pattern, count, expected) {
  const report = join(dir, label + '.json')
  const result = spawnSync(
    process.execPath,
    [
      vitest,
      'run',
      '--project',
      'main',
      '--no-fsModuleCache',
      ...(expected ? ['--config', 'scripts/validation/approvalFaults.mjs'] : []),
      '--reporter=json',
      '--outputFile',
      report,
      '-t',
      pattern,
      ...files.map((file) => 'src/main/ai/' + file + '.test.ts')
    ],
    {
      encoding: 'utf8',
      timeout: 120000,
      env: { ...process.env, CHERRY_APPROVAL_AUDIT: label === 'strict' ? '1' : '0', CHERRY_APPROVAL_FAULT: label }
    }
  )
  if (result.error) throw result.error
  if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr)
  const { testResults } = JSON.parse(readFileSync(report, 'utf8'))
  const tests = testResults
    .flatMap((s) => s.assertionResults)
    .filter((t) => t.status === 'passed' || t.status === 'failed')
  if (label === 'baseline' || label === 'restored') {
    for (const [name, file, filter, n] of cases) {
      const suite = testResults.find((s) => s.name.replaceAll('\\', '/').endsWith('/' + file + '.test.ts'))
      const observed = suite?.assertionResults.filter(
        (t) => tests.includes(t) && new RegExp(filter, 'i').test(t.fullName)
      )
      if (observed?.length !== n) throw new Error(`${label} missing controls for ${name}`)
    }
  }
  if (tests.length !== count)
    throw new Error(`${label} ran ${tests.length}/${count} tests. ${result.stderr.slice(-500)}`)
  const failures = tests.filter((t) => t.status === 'failed')
  const ok = expected
    ? result.status === 1 &&
      failures.length === count &&
      failures.every((t) => t.failureMessages.some((message) => expected.test(message.split('\n')[0])))
    : result.status === 0 && failures.length === 0
  console.log(
    ok ? 'PASS' : 'FAIL',
    label,
    expected ? (ok ? 'fault detected' : 'missing expected failure') : `${count - failures.length}/${count} passed`
  )
  if (!ok) {
    process.exitCode = 1
    for (const t of failures) console.error(t.fullName, t.failureMessages[0]?.split('\n')[0])
  }
}

try {
  const files = [...new Set(cases.map(([, file]) => file))]
  const counts = new Map(cases.map(([, , pattern, count]) => [pattern, count]))
  const controls = [files, [...counts.keys()].join('|'), [...counts.values()].reduce((a, b) => a + b)]
  run('baseline', ...controls)
  if (!process.exitCode) {
    for (const [name, file, pattern, count, expected] of cases) run(name, [file], pattern, count, expected)
    run('restored', ...controls)
    run('strict', [desktop, chat, pi], [bridge, resume, task].join('|'), 9)
  }
} catch (error) {
  console.error('INCOMPLETE', error)
  process.exitCode = 2
} finally {
  rmSync(dir, { recursive: true, force: true })
}
