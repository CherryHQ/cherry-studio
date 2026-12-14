import { existsSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { resolveKnipSpawn } from '../knip-report'

describe('resolveKnipSpawn', () => {
  it('invokes JavaScript npm_execpath launchers through process.execPath', () => {
    const spec = resolveKnipSpawn(true, ['--workspace', 'packages/ui'], {
      npm_execpath: 'C:\\Users\\dev\\AppData\\Local\\pnpm\\pnpm.cjs'
    })

    expect(spec.command).toBe(process.execPath)
    expect(spec.args).toEqual([
      'C:\\Users\\dev\\AppData\\Local\\pnpm\\pnpm.cjs',
      'exec',
      'knip',
      '--reporter',
      'json',
      '--production',
      '--workspace',
      'packages/ui'
    ])
  })

  it('falls back to Knip JS bin via process.execPath when npm_execpath is a Windows .cmd shim', () => {
    const spec = resolveKnipSpawn(false, ['--workspace', '.'], {
      npm_execpath: 'C:\\Users\\dev\\AppData\\Local\\Corepack\\pnpm.cmd'
    })

    expect(spec.command).toBe(process.execPath)
    expect(spec.args[0]).toMatch(/knip\.js$/)
    expect(existsSync(spec.args[0])).toBe(true)
    expect(spec.args.slice(1)).toEqual(['--reporter', 'json', '--workspace', '.'])
  })

  it('falls back to Knip JS bin via process.execPath when npm_execpath is unset', () => {
    const spec = resolveKnipSpawn(false, [], {})

    expect(spec.command).toBe(process.execPath)
    expect(spec.args[0]).toMatch(/knip\.js$/)
    expect(existsSync(spec.args[0])).toBe(true)
    expect(spec.args.slice(1)).toEqual(['--reporter', 'json'])
  })
})
