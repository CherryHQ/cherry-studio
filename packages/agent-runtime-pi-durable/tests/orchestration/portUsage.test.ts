import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, expectTypeOf, it } from 'vitest'

import { keys } from '../../src/behavior/core/keys'
import type { HostPorts, ThreadHost } from '../../src/behavior/ports/host'
import { HARNESS_PORT_METHODS } from '../contract/portMethods'

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : [path]
  })
const sources = (dir: string, except = '') =>
  files(fileURLToPath(new URL(dir, import.meta.url)))
    .filter((path) => except === '' || !path.endsWith(except))
    .map((path) => readFileSync(path, 'utf8'))
    .join('\n')
const orchestration = sources('../../src/behavior/orchestration/')
const fixtures = sources('../contract/')
const writers = `${sources('../../src/behavior/core/', 'keys.ts')}\n${orchestration}`

type Methods<T> = {
  [P in keyof T & string]: T[P] extends (...args: never[]) => unknown ? P : `${P}.${Extract<keyof T[P], string>}`
}[keyof T & string]
type HostPortMethod = Methods<Omit<HostPorts, 'settings'>> | Methods<ThreadHost>
const HOST_PORT_METHODS = [
  'approvals.authorize',
  'questions.ask',
  'models.find',
  'models.current',
  'verifier.verify',
  'outputStore.save',
  'observation.emit',
  'forThread',
  'permissionMode'
] as const satisfies readonly HostPortMethod[]
const called = (method: string) => {
  const [port, name] = method.split('.')
  if (!name) return new RegExp(`\\b${port}\\(`)
  return new RegExp(`\\b${port}\\s*\\.\\s*${name}\\(`)
}

describe('port usage (guardrail 2)', () => {
  // Catches a host port method added without being listed here, which would escape the check below.
  it('lists every host port method', () => {
    expectTypeOf<Exclude<HostPortMethod, (typeof HOST_PORT_METHODS)[number]>>().toEqualTypeOf<never>()
  })

  // Catches a port method no orchestration code calls: every adapter would implement and test an unused operation.
  it.each([...HARNESS_PORT_METHODS, ...HOST_PORT_METHODS])('behavior or the contract uses %s', (method) => {
    expect(method.endsWith('.register') ? fixtures : orchestration).toMatch(called(method))
  })

  // Catches a key format nothing derives any more, which adapters and the README would still carry (Stage C Task 1).
  it.each(Object.keys(keys))('a rule or the orchestration derives keys.%s', (name) => {
    expect(writers).toMatch(new RegExp(`\\bkeys\\.${name}\\(`))
  })
})
