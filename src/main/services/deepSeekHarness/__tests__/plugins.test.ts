import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readDeepSeekHarnessPluginInventory, toPluginInstallSpec } from '../plugins'

let home: string

async function writeProfile(
  name: string,
  dependencies: Record<string, string>,
  bundles: string[] = Object.keys(dependencies)
) {
  const dir = path.join(home, 'profiles', name)
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: `dsh-profile-${name}`,
      dependencies,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', ...bundles] } }
    })
  )
}

describe('readDeepSeekHarnessPluginInventory', () => {
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'dsh-plugins-'))
  })

  afterEach(async () => {
    await rm(home, { recursive: true, force: true })
  })

  it('offers plugins installed in other profiles that the acp profile lacks', async () => {
    await writeProfile('acp', { 'dsh-plugin-shared': '1.0.0' })
    await writeProfile('web', { '@nanmicoder/dsh-agent-teams': '0.1.33', 'dsh-plugin-shared': '1.0.0' })

    await expect(readDeepSeekHarnessPluginInventory(home)).resolves.toEqual({
      installed: [{ name: 'dsh-plugin-shared', spec: '1.0.0', profile: 'acp' }],
      available: [{ name: '@nanmicoder/dsh-agent-teams', spec: '0.1.33', profile: 'web' }]
    })
  })

  it('ignores plain dependencies that dsh did not activate as profile bundles', async () => {
    await writeProfile('web', { 'dsh-plugin-real': '1.0.0', 'left-pad': '1.3.0' }, ['dsh-plugin-real'])

    const { available } = await readDeepSeekHarnessPluginInventory(home)

    expect(available.map(({ name }) => name)).toEqual(['dsh-plugin-real'])
  })

  it('takes a plugin listed by several profiles from Desktop first, then Web', async () => {
    await writeProfile('custom', { 'dsh-plugin-x': '3.0.0' })
    await writeProfile('web', { 'dsh-plugin-x': '2.0.0' })
    await writeProfile('desktop', { 'dsh-plugin-x': '1.0.0' })

    const { available } = await readDeepSeekHarnessPluginInventory(home)

    expect(available).toEqual([{ name: 'dsh-plugin-x', spec: '1.0.0', profile: 'desktop' }])
  })

  it('skips unreadable profiles and returns an empty inventory for a home without profiles', async () => {
    await expect(readDeepSeekHarnessPluginInventory(home)).resolves.toEqual({ installed: [], available: [] })
    await mkdir(path.join(home, 'profiles', 'broken'), { recursive: true })
    await writeFile(path.join(home, 'profiles', 'broken', 'package.json'), '{not json')
    await writeProfile('web', { 'dsh-plugin-ok': '1.0.0' })

    const { available } = await readDeepSeekHarnessPluginInventory(home)

    expect(available.map(({ name }) => name)).toEqual(['dsh-plugin-ok'])
  })
})

describe('toPluginInstallSpec', () => {
  const dshHome = path.join(tmpdir(), 'dsh-home')

  it('pins registry versions to the package name', () => {
    expect(toPluginInstallSpec({ name: '@scope/plugin', spec: '0.1.33', profile: 'web' }, dshHome)).toBe(
      '@scope/plugin@0.1.33'
    )
  })

  it('passes git specs through unchanged', () => {
    expect(
      toPluginInstallSpec(
        { name: 'dsh-agent-teams', spec: 'github:NanmiCoder/dsh-agent-teams', profile: 'web' },
        dshHome
      )
    ).toBe('github:NanmiCoder/dsh-agent-teams')
  })

  it('resolves a relative local spec against the profile that recorded it', () => {
    expect(toPluginInstallSpec({ name: 'local', spec: 'file:../../plugins/local', profile: 'web' }, dshHome)).toBe(
      `file:${path.join(dshHome, 'plugins', 'local')}`
    )
  })
})
