import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { type DeepSeekHarnessPluginSource, readDeepSeekHarnessPluginInventory, toPluginInstallSpec } from '../plugins'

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

  it('never offers a package that acp declares but has not activated', async () => {
    await writeProfile('acp', { 'dsh-plugin-x': '1.0.0' }, [])
    await writeProfile('web', { 'dsh-plugin-x': '2.0.0' })

    await expect(readDeepSeekHarnessPluginInventory(home)).resolves.toEqual({ installed: [], available: [] })
  })

  it('shows specs without URL user information', async () => {
    await writeProfile('web', { 'private-plugin': 'git+https://user:s3cret-token@git.example.com/team/plugin.git' })

    const { available } = await readDeepSeekHarnessPluginInventory(home)

    expect(available).toEqual([
      { name: 'private-plugin', spec: 'git+https://git.example.com/team/plugin.git', profile: 'web' }
    ])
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
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'dsh-plugin-spec-'))
  })

  afterEach(async () => {
    await rm(home, { recursive: true, force: true })
  })

  const source = (name: string, spec: string): DeepSeekHarnessPluginSource => ({
    name,
    spec,
    profile: 'web',
    dir: path.join(home, 'profiles', 'web')
  })

  async function installAs(key: string, packageName: string) {
    const dir = path.join(home, 'profiles', 'web', 'node_modules', key)
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: packageName }))
  }

  it('pins registry versions and npm aliases to the recorded key', async () => {
    await expect(toPluginInstallSpec(source('@scope/plugin', '0.1.33'))).resolves.toBe('@scope/plugin@0.1.33')
    await expect(toPluginInstallSpec(source('teams', 'npm:@nanmicoder/dsh-agent-teams@0.1.33'))).resolves.toBe(
      'teams@npm:@nanmicoder/dsh-agent-teams@0.1.33'
    )
  })

  it('passes a git spec through when the key is the package name', async () => {
    await installAs('@nanmicoder/dsh-agent-teams', '@nanmicoder/dsh-agent-teams')

    await expect(
      toPluginInstallSpec(source('@nanmicoder/dsh-agent-teams', 'github:NanmiCoder/dsh-agent-teams'))
    ).resolves.toBe('github:NanmiCoder/dsh-agent-teams')
  })

  it('keeps an aliased git or local dependency under its recorded key', async () => {
    await installAs('teams-alias', '@nanmicoder/dsh-agent-teams')
    await installAs('local-alias', 'dsh-local-plugin')

    await expect(toPluginInstallSpec(source('teams-alias', 'github:NanmiCoder/dsh-agent-teams'))).resolves.toBe(
      'teams-alias@github:NanmiCoder/dsh-agent-teams'
    )
    await expect(toPluginInstallSpec(source('local-alias', 'file:../../plugins/local'))).resolves.toBe(
      `local-alias@file:${path.join(home, 'plugins', 'local')}`
    )
  })

  it('resolves a relative local spec against the profile that recorded it', async () => {
    await installAs('local', 'local')

    await expect(toPluginInstallSpec(source('local', 'file:../../plugins/local'))).resolves.toBe(
      `file:${path.join(home, 'plugins', 'local')}`
    )
  })

  it('drops URL user information so credentials never reach the dsh arguments', async () => {
    await installAs('private-plugin', 'private-plugin')

    await expect(
      toPluginInstallSpec(source('private-plugin', 'git+https://user:s3cret-token@git.example.com/team/plugin.git'))
    ).resolves.toBe('git+https://git.example.com/team/plugin.git')
  })
})
