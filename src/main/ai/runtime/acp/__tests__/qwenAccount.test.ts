import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { readQwenAccount } from '@cherrystudio/agent-runtime-qwen-acp'

describe('readQwenAccount', () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function makeHome() {
    const home = await mkdtemp(path.join(os.tmpdir(), 'qwen-account-test-'))
    dirs.push(home)
    const qwenDir = path.join(home, '.qwen')
    await mkdir(qwenDir, { recursive: true })
    return { home, qwenDir }
  }

  it('reports signed-in for configured openai provider credentials', async () => {
    const { home, qwenDir } = await makeHome()
    await writeFile(
      path.join(qwenDir, 'settings.json'),
      JSON.stringify({
        env: { QWENCLOUD_KEY: 'sk-test' },
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'qwen4-max', baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1' },
        modelProviders: { openai: [{ id: 'qwen4-max', envKey: 'QWENCLOUD_KEY' }] }
      })
    )

    await expect(readQwenAccount({ env: { HOME: home } }, undefined, new AbortController().signal)).resolves.toEqual({
      status: 'signed-in',
      account: { displayName: 'OpenAI (token-plan.maas.qianwenaiapi.com)' }
    })
  })

  it('reports signed-out when qwen-subscription only has an incomplete signInAttempt without tokens', async () => {
    const { home, qwenDir } = await makeHome()
    await writeFile(
      path.join(qwenDir, 'settings.json'),
      JSON.stringify({ security: { auth: { selectedType: 'qwen-subscription' } } })
    )
    await writeFile(
      path.join(qwenDir, 'subscription_credentials.json'),
      JSON.stringify({ baseUrl: 'https://qwen.ai', signInAttempt: { state: 'pending' } })
    )

    await expect(readQwenAccount({ env: { HOME: home } }, undefined, new AbortController().signal)).resolves.toEqual({
      status: 'signed-out'
    })

    await writeFile(path.join(qwenDir, 'subscription_credentials.json'), JSON.stringify({ accessToken: 'tok-live' }))
    await expect(readQwenAccount({ env: { HOME: home } }, undefined, new AbortController().signal)).resolves.toEqual({
      status: 'signed-in',
      account: { displayName: 'Qwen Subscription' }
    })

    await writeFile(
      path.join(qwenDir, 'subscription_credentials.json'),
      JSON.stringify({
        revision: 'rev-1',
        baseUrl: 'https://qwen.ai',
        clientId: 'cid',
        tokens: { access_token: 'tok-live' }
      })
    )
    await expect(readQwenAccount({ env: { HOME: home } }, undefined, new AbortController().signal)).resolves.toEqual({
      status: 'signed-in',
      account: { displayName: 'Qwen Subscription' }
    })

    await writeFile(
      path.join(qwenDir, 'subscription_credentials.json'),
      JSON.stringify({ tokens: { access_token: 'expired', expiry_date: Date.now() - 60_000 } })
    )
    await expect(readQwenAccount({ env: { HOME: home } }, undefined, new AbortController().signal)).resolves.toEqual({
      status: 'signed-out'
    })

    await writeFile(
      path.join(qwenDir, 'subscription_credentials.json'),
      JSON.stringify({ tokens: { refresh_token: 'refresh-ok' } })
    )
    await expect(readQwenAccount({ env: { HOME: home } }, undefined, new AbortController().signal)).resolves.toEqual({
      status: 'signed-in',
      account: { displayName: 'Qwen Subscription' }
    })
  })

  it('validates qwen-oauth credentials including expiry_date', async () => {
    const { home, qwenDir } = await makeHome()
    await writeFile(
      path.join(qwenDir, 'settings.json'),
      JSON.stringify({ security: { auth: { selectedType: 'qwen-oauth' } } })
    )
    await writeFile(
      path.join(qwenDir, 'oauth_creds.json'),
      JSON.stringify({ access_token: 'expired', expiry_date: Date.now() - 60_000 })
    )

    await expect(readQwenAccount({ env: { HOME: home } }, undefined, new AbortController().signal)).resolves.toEqual({
      status: 'signed-out'
    })

    await writeFile(path.join(qwenDir, 'oauth_creds.json'), JSON.stringify({ refresh_token: 'refresh-ok' }))
    await expect(readQwenAccount({ env: { HOME: home } }, undefined, new AbortController().signal)).resolves.toEqual({
      status: 'signed-in',
      account: { displayName: 'Qwen OAuth' }
    })
  })

  it('falls back to environment keys when settings.json is absent', async () => {
    const { home } = await makeHome()
    await expect(readQwenAccount({ env: { HOME: home } }, undefined, new AbortController().signal)).resolves.toEqual({
      status: 'signed-out'
    })
    await expect(
      readQwenAccount({ env: { HOME: home, DASHSCOPE_API_KEY: 'sk-dash' } }, undefined, new AbortController().signal)
    ).resolves.toEqual({
      status: 'signed-in',
      account: { displayName: 'API Key' }
    })
  })
})
