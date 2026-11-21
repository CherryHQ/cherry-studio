import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const binary = join(dirname(require.resolve('oxlint/package.json')), 'bin/oxlint')
const repositoryConfig = new URL('../../../oxlint.config.ts', import.meta.url).href
const directory = mkdtempSync(join(tmpdir(), 'cherry-anti-slop-'))
const config = join(directory, 'oxlint.config.ts')

writeFileSync(config, `export { default } from ${JSON.stringify(repositoryConfig)}\n`)

afterAll(() => rmSync(directory, { recursive: true, force: true }))

function lint(source: string, rule?: string, filename = 'probe.ts') {
  const file = join(directory, filename)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, source)

  let selectedConfig = config
  if (rule) {
    selectedConfig = join(directory, 'rule.config.ts')
    const fullRule = rule === 'no-accumulating-spread' ? `oxc/${rule}` : `quality/${rule}`
    writeFileSync(
      selectedConfig,
      `import base from ${JSON.stringify(repositoryConfig)}\nexport default { extends: [base], rules: { ${JSON.stringify(fullRule)}: 'error' } }\n`
    )
  }

  const result = spawnSync(
    process.execPath,
    [binary, '--config', selectedConfig, '--format', 'json', '--deny-warnings', '--no-ignore', file],
    {
      encoding: 'utf8'
    }
  )

  if (result.error) throw result.error

  return { status: result.status, ...JSON.parse(result.stdout) }
}

describe('available @cloudflare/oxlint-config quality rules', () => {
  it.each([
    ['no-reflect-apply', 'export const result = Reflect.apply(Math.max, undefined, [1, 2])'],
    [
      'no-reduce-accumulator-copy',
      'export const result = [1, 2].reduce((acc, item) => acc.concat([item]), [] as number[])'
    ],
    ['no-unknown-type-aliases', 'export type Boundary = unknown'],
    [
      'no-widen-then-assert',
      'const known = "value"; const broad: unknown = known; export const result = broad as string'
    ],
    ['no-reflect-get', 'export const result = Reflect.get({ value: 1 }, "value")'],
    ['no-accumulating-spread', 'export const result = [1, 2].reduce((acc, item) => [...acc, item], [] as number[])'],
    ['no-object-parameters', 'export function read(value: object) { return value }'],
    ['no-array-filter-map', 'export const result = [1, 2].filter(value => value > 0).map(value => value * 2)'],
    ['no-unknown-returns', 'export function read(): unknown { return "value" }'],
    ['no-conditional-empty-object-spread', 'export const result = { ...(Math.random() > 0.5 ? { value: 1 } : {}) }'],
    ['no-chained-type-assertions', 'export const result = "value" as unknown as number'],
    ['no-unsafe-dictionary-type', 'export type Metadata = Record<string, unknown>']
  ])('enforces %s in the repository gate', (rule, source) => {
    const result = lint(source)
    expect(result.status).toBe(1)
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: `${rule === 'no-accumulating-spread' ? 'oxc' : 'quality'}(${rule})`,
          severity: 'error'
        })
      ])
    )
  })

  it.each([
    ['no-reflect-apply', 'export const result = Reflect.apply(Math.max, undefined, [1, 2])'],
    [
      'no-reduce-accumulator-copy',
      'export const result = [1, 2].reduce((acc, item) => acc.concat([item]), [] as number[])'
    ],
    ['no-unknown-type-aliases', 'export type Boundary = unknown'],
    [
      'no-widen-then-assert',
      'const known = "value"; const broad: unknown = known; export const result = broad as string'
    ],
    ['no-reflect-get', 'export const result = Reflect.get({ value: 1 }, "value")'],
    ['no-accumulating-spread', 'export const result = [1, 2].reduce((acc, item) => [...acc, item], [] as number[])'],
    ['no-object-parameters', 'export function read(value: object) { return value }'],
    ['no-array-filter-map', 'export const result = [1, 2].filter(value => value > 0).map(value => value * 2)'],
    ['no-unknown-returns', 'export function read(): unknown { return "value" }'],
    ['no-conditional-empty-object-spread', 'export const result = { ...(Math.random() > 0.5 ? { value: 1 } : {}) }'],
    ['no-chained-type-assertions', 'export const result = "value" as unknown as number'],
    ['no-unsafe-dictionary-type', 'export type Metadata = Record<string, unknown>'],
    ['no-known-value-widening', 'export const result: unknown = "value"']
  ])('rejects %s violations when enabled', (rule, source) => {
    const targeted = lint(source, rule)
    expect(targeted.status).toBe(1)
    expect(targeted.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: `${rule === 'no-accumulating-spread' ? 'oxc' : 'quality'}(${rule})`,
          severity: 'error'
        })
      ])
    )
  })
  it.each([
    ['no-array-filter-map', 'export const result = [1, 2].flatMap(value => value > 0 ? [value * 2] : [])'],
    [
      'no-reduce-accumulator-copy',
      'export const result = [1, 2].reduce((acc: number[], item) => { acc.push(item); return acc }, [])'
    ],
    ['no-widen-then-assert', 'export const values = ["first", "second"] as const'],
    ['no-unsafe-dictionary-type', 'import { z } from "zod";\nexport const userSchema = z.object({ name: z.string() })'],
    ['no-object-parameters', 'export function read(value: { name: string }) { return value.name }'],
    ['no-known-value-widening', 'export function read(value: string | number) { return typeof value === "string" }'],
    ['no-known-value-widening', 'export const available = typeof document !== "undefined"']
  ] as const)('accepts supported code (%s): %s', (rule, source) => {
    const result = lint(source)
    expect(result.status).toBe(0)
    expect(result.diagnostics).toEqual([])

    const targeted = lint(source, rule)
    expect(targeted.status).toBe(0)
    expect(targeted.diagnostics).toEqual([])
  })

  it.each([
    'probe.test.ts',
    'probe.spec.tsx',
    'probe.test.mts',
    '__tests__/helper.ts',
    '__mocks__/helper.ts',
    'nested/test_utils/helper.ts',
    'packages/aiCore/setupVitest.ts',
    'packages/agent-behavior/src/contract/helper.ts',
    'packages/agent-behavior/src/fake/helper.ts',
    'scripts/e2e/regression/helper.ts',
    'scripts/test-doc2x-e2e.ts',
    'scripts/utility-process-smoke/harness/helper.ts',
    'scripts/voice-runtime-smoke/helper.ts',
    'nested/tests/helper.ts'
  ])('exempts test code from quality rules while retaining other lint rules in %s', (filename) => {
    const boundary = lint(
      `export type Boundary = unknown;
export type Metadata = Record<string, unknown>;
export function read(value: object): unknown { return value }
export const result = "value" as unknown as number;
export const reflected = Reflect.get({ value: 1 }, "value");
export const applied = Reflect.apply(Math.max, undefined, [1, 2]);
export const mapped = [1, 2].filter(value => value > 0).map(value => value * 2);
export const spread = { ...(Math.random() > 0.5 ? { value: 1 } : {}) };
export const copied = [1, 2].reduce((acc, item) => acc.concat([item]), [] as number[]);
export const accumulated = [1, 2].reduce((acc, item) => [...acc, item], [] as number[]);`,
      undefined,
      filename
    )
    expect(boundary.status).toBe(0)
    expect(boundary.diagnostics).toEqual([])

    const invalid = lint('export const result = eval("1")', undefined, filename)
    expect(invalid.status).toBe(1)
    expect(invalid.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'eslint(no-eval)', severity: 'error' })])
    )
  })
})
