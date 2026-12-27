import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { getExpectedReleaseArtifacts, getReleaseChannel } from '../release/artifacts'

const projectRoot = path.join(import.meta.dirname, '..', '..')
describe('desktop packaging', () => {
  it('keeps the existing global product and update identity', () => {
    const config = parse(readFileSync(path.join(projectRoot, 'electron-builder.yml'), 'utf8'))

    expect({
      appId: config.appId,
      nsisGuid: config.nsis.guid,
      productName: config.productName,
      protocol: config.protocols[0].schemes[0],
      publish: config.publish,
      windowsArtifactName: config.win.artifactName
    }).toEqual({
      appId: 'com.kangfenmao.CherryStudio',
      nsisGuid: '41a4ccd8-bcc0-5710-9eee-0e164da68057',
      productName: 'Cherry Studio',
      protocol: 'cherrystudio',
      publish: expect.objectContaining({ provider: 'generic', url: 'https://releases.cherry-ai.com' }),
      windowsArtifactName: '${productName}-${version}-${arch}-setup.${ext}'
    })
  })

  it.each([
    ['2.1.0', 'latest'],
    ['2.1.0-rc.1', 'rc'],
    ['2.1.0-beta.2', 'beta']
  ])('maps %s to its update channel', (version, channel) => {
    expect(getReleaseChannel(version)).toBe(channel)
  })

  it('defines the complete Linux artifact contract', () => {
    expect(
      getExpectedReleaseArtifacts({
        platform: 'linux',
        productName: 'Cherry Studio',
        version: '2.1.0-rc.1'
      })
    ).toEqual({
      files: [
        'Cherry-Studio-2.1.0-rc.1-linux-x64.AppImage',
        'Cherry-Studio-2.1.0-rc.1-linux-x64.deb',
        'Cherry-Studio-2.1.0-rc.1-linux-x64.rpm',
        'Cherry-Studio-2.1.0-rc.1-linux-arm64.AppImage',
        'Cherry-Studio-2.1.0-rc.1-linux-arm64.deb',
        'Cherry-Studio-2.1.0-rc.1-linux-arm64.rpm'
      ],
      manifests: [
        {
          file: 'rc-linux.yml',
          urls: ['Cherry-Studio-2.1.0-rc.1-linux-x64.AppImage']
        },
        {
          file: 'rc-linux-arm64.yml',
          urls: ['Cherry-Studio-2.1.0-rc.1-linux-arm64.AppImage']
        }
      ]
    })
  })

  it('requires both macOS updater blockmaps', () => {
    expect(
      getExpectedReleaseArtifacts({
        platform: 'mac',
        productName: 'Cherry Studio',
        version: '2.1.0'
      }).files
    ).toEqual([
      'Cherry-Studio-2.1.0-mac-x64.zip',
      'Cherry-Studio-2.1.0-mac-x64.zip.blockmap',
      'Cherry-Studio-2.1.0-mac-arm64.zip',
      'Cherry-Studio-2.1.0-mac-arm64.zip.blockmap',
      'Cherry-Studio-2.1.0-mac-x64.dmg',
      'Cherry-Studio-2.1.0-mac-arm64.dmg'
    ])
  })
})
