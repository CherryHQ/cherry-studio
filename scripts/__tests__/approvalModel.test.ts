import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, expect, it } from 'vitest'

import { checkApprovalTrace } from '../../tests/helpers/approvalTrace'

const root = fileURLToPath(new URL('../../', import.meta.url))
const cli = join(dirname(createRequire(import.meta.url).resolve('tla/package.json')), 'dist/cli.js')
// Keep counterexample files out of the checkout and the model independent of the workspace tsconfig.
const temp = mkdtempSync(join(tmpdir(), 'approval-'))
afterAll(() => rmSync(temp, { recursive: true, force: true }))

function run(name: string, file: string, mutation?: [string, string, string]) {
  const dir = join(temp, name)
  for (const path of [
    'tests/fixtures/approval',
    'src/main/ai/toolApproval/toolDecision.ts',
    'src/main/ai/toolApproval/nativeDecision.ts'
  ]) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    cpSync(join(root, path), join(dir, path), { recursive: true })
  }
  if (mutation) {
    const [target, from, to] = mutation
    const path = join(dir, target)
    const source = readFileSync(path, 'utf8')
    expect(source.split(from)).toHaveLength(2)
    writeFileSync(path, source.replace(from, to))
  }
  const result = spawnSync(process.execPath, [cli, file], {
    cwd: join(dir, 'tests/fixtures/approval'),
    encoding: 'utf8',
    timeout: 25000
  })
  if (result.error) throw result.error
  return { code: result.status, log: result.stdout + result.stderr }
}

it.each([
  ['decision.tla.ts', 5760],
  ['nativeDecision.tla.ts', 12000],
  ['Approval.tla', 957]
] as const)(
  'explores the complete %s domain',
  (file, states) => {
    const { code, log } = run('baseline-' + file, file)
    expect(code, log).toBe(0)
    expect(log).toContain(`, ${states} distinct states found, 0 states left on queue.`)
    expect(log).not.toContain('tla-ts calls no ')
  },
  30000
)

it('detects a disabled tool granted access even under Full Access', () => {
  const result = run('disabled', 'decision.tla.ts', [
    'src/main/ai/toolApproval/toolDecision.ts',
    'if (!access.enabled) return {',
    "if (!access.enabled && mode !== 'bypassPermissions') return {"
  ])
  expect(result.code, result.log).toBe(12)
  expect(result.log).toContain('Invariant consent is violated')
}, 30000)

it('detects a mandatory approval skipped in Full Access', () => {
  const result = run('always-ask', 'decision.tla.ts', [
    'src/main/ai/toolApproval/toolDecision.ts',
    '!access.alwaysAsk &&',
    '(!access.alwaysAsk || mode === "bypassPermissions") &&'
  ])
  expect(result.code, result.log).toBe(12)
  expect(result.log).toContain('Invariant consent is violated')
}, 30000)

it('detects an SDK projection that hides the need for approval', () => {
  const result = run('exposure', 'decision.tla.ts', [
    'src/main/ai/toolApproval/toolDecision.ts',
    "needsApproval: decision.kind !== 'allow'",
    "needsApproval: decision.kind === 'block'"
  ])
  expect(result.code, result.log).toBe(12)
  expect(result.log).toContain('Invariant discovery is violated')
}, 30000)

it.each([
  ['binding', '/\\ i=j', ''],
  ['target', '/\\ j=i', ''],
  ['replay', 'phase[i]="ready"\n  /\\ phase\'=', 'phase[i] \\in {"ready","sent"}\n  /\\ phase\'='],
  [
    'restore',
    '/\\ UNCHANGED vars',
    `/\\ phase'=[phase EXCEPT ![i]="ready"] /\\ UNCHANGED <<automatic,mode,cards,used,proof>>`
  ]
])('rejects a broken %s transition', (name, from, to) => {
  const result = run(name, 'Approval.tla', ['tests/fixtures/approval/Approval.tla', from, to])
  expect(result.code, result.log).toBe(12)
  expect(result.log).toContain('Invariant Safe is violated')
})

it('replays interleaved responses, cancellation and policy changes against the complete graph', async () => {
  await checkApprovalTrace(
    ['Begin(1)', 'Begin(2)', 'Answer(2,2)', 'Answer(1,1)', 'Send(1,1)', 'Send(2,2)'],
    'sent,sent'
  )
  await checkApprovalTrace(['Begin(1)', 'Begin(2)', 'Stop(2)', 'Restore(1)', 'Answer(1,1)', 'Send(1,1)'], 'sent,dead')
  await checkApprovalTrace(['Begin(1)', 'Switch("plan")'], 'dead')
  await checkApprovalTrace(['Begin(1)', 'Change(1)'], 'dead', true)
})

it.each([
  ['empty', [], 'INCOMPLETE'],
  ['missing dispatch', ['Begin(1)', 'Answer(1,1)'], 'INCOMPLETE'],
  ['duplicate card', ['Begin(1)', 'Begin(1)'], 'FAIL'],
  ['cross-call answer', ['Begin(1)', 'Begin(2)', 'Answer(1,2)'], 'FAIL'],
  ['unapproved send', ['Begin(1)', 'Send(1,1)'], 'FAIL'],
  ['substitution', ['Begin(1)', 'Answer(1,1)', 'Send(1,2)'], 'FAIL'],
  ['denied bridge call', ['Begin(1)', 'Stop(1)', 'Send(1,1)'], 'FAIL'],
  ['revoked grant', ['Begin(1)', 'Answer(1,1)', 'Stop(1)', 'Send(1,1)'], 'FAIL'],
  ['restored message', ['Begin(1)', 'Answer(1,1)', 'Send(1,1)', 'Restore(1)', 'Send(1,1)'], 'FAIL']
] as const)('rejects %s evidence', async (_, steps, status) => {
  await expect(checkApprovalTrace([...steps], 'sent')).rejects.toThrow(status)
})

it.each([
  [
    'hard block bypassed',
    "if (facts.hardBlock !== undefined) return { kind: 'block', reason: facts.hardBlock }",
    "if (facts.hardBlock !== undefined && mode !== 'bypassPermissions') return { kind: 'block', reason: facts.hardBlock }",
    'Invariant hardBlockAlwaysBlocks is violated'
  ],
  [
    'alwaysAsk bypassed',
    "if (mode === 'bypassPermissions' && !facts.alwaysAsk) return { kind: 'allow' }",
    "if (mode === 'bypassPermissions') return { kind: 'allow' }",
    'Invariant alwaysAskNeverAutoAllows is violated'
  ],
  ['plan mode bypassed', 'if (inPlan) {', 'if (false && inPlan) {', 'Invariant exactNativeContract is violated'],
  [
    'interactive-only without responder in bypass',
    'if ((facts.interactiveOnly || facts.alwaysAsk) && !canAnswer) {',
    "if ((facts.interactiveOnly || facts.alwaysAsk) && !canAnswer && mode !== 'bypassPermissions') {",
    'Invariant interactiveRequiresResponder is violated'
  ],
  [
    'headless edit allowed on ended turn',
    "interaction.currentTurn === 'headless' &&",
    '',
    'Invariant exactNativeContract is violated'
  ]
] as const)(
  'detects native policy mutation: %s',
  (name, from, to, expected) => {
    const result = run('native-' + name.replaceAll(/\s+/g, '-'), 'nativeDecision.tla.ts', [
      'src/main/ai/toolApproval/nativeDecision.ts',
      from,
      to
    ])
    expect(result.code, result.log).toBe(12)
    expect(result.log).toContain(expected)
  },
  30000
)

it('finds a ready call that can wait forever without dispatch fairness', () => {
  const result = run('progress', 'Approval.tla', [
    'tests/fixtures/approval/Approval.tla',
    '/\\ (\\A i \\in Calls: WF_vars(Send(i,i)))',
    ''
  ])
  expect(result.code, result.log).toBe(13)
  expect(result.log).toContain('Temporal property Settles was violated')
})
