import { afterEach, describe, expect, it, vi } from 'vitest'

import { CherryCloudLoopbackCallback } from '../CherryCloudLoopbackCallback'

describe('CherryCloudLoopbackCallback', () => {
  let receiver: CherryCloudLoopbackCallback | null = null

  afterEach(() => receiver?.dispose())

  it('accepts one callback on an ephemeral 127.0.0.1 port', async () => {
    const callback = vi.fn(async (url: URL): Promise<void> => {
      void url
    })
    receiver = await CherryCloudLoopbackCallback.open(callback, 'http://127.0.0.1:8084')

    const ignored = await fetch(`http://127.0.0.1:${receiver.port}/other`)
    expect(ignored.status).toBe(404)

    const response = await fetch(
      `http://127.0.0.1:${receiver.port}/cloud-auth/callback?authorization_id=id&state=state&handoff_code=code`,
      { redirect: 'manual' }
    )
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('http://127.0.0.1:8084/login/complete#desktop_result=success')
    expect(callback).toHaveBeenCalledTimes(1)
    expect(callback.mock.calls[0][0].toString()).toBe(
      `http://127.0.0.1:${receiver.port}/cloud-auth/callback?authorization_id=id&state=state&handoff_code=code`
    )
  })

  it('keeps listening when callback validation fails', async () => {
    const callback = vi.fn(async (url: URL) => {
      if (url.searchParams.get('state') === 'wrong') throw new Error('invalid callback')
    })
    receiver = await CherryCloudLoopbackCallback.open(callback, 'http://127.0.0.1:8084')

    const invalid = await fetch(`http://127.0.0.1:${receiver.port}/cloud-auth/callback?state=wrong`, {
      redirect: 'manual'
    })
    expect(invalid.status).toBe(303)
    expect(invalid.headers.get('location')).toBe('http://127.0.0.1:8084/login/complete#desktop_result=invalid')

    const valid = await fetch(`http://127.0.0.1:${receiver.port}/cloud-auth/callback?state=expected`, {
      redirect: 'manual'
    })
    expect(valid.status).toBe(303)
    expect(valid.headers.get('location')).toBe('http://127.0.0.1:8084/login/complete#desktop_result=success')
    expect(callback).toHaveBeenCalledTimes(2)
  })

  it('names the signed-in account on a successful completion page only', async () => {
    const accountId = '00000000-0000-4000-8000-000000000020'
    receiver = await CherryCloudLoopbackCallback.open(async () => accountId, 'https://cloud.cherryai.com')
    const success = await fetch(`http://127.0.0.1:${receiver.port}/cloud-auth/callback?code=code&state=state`, {
      redirect: 'manual'
    })
    expect(success.headers.get('location')).toBe(
      `https://cloud.cherryai.com/login/complete#desktop_result=success&profile=${accountId}`
    )

    receiver.dispose()
    receiver = await CherryCloudLoopbackCallback.open(async () => accountId, 'https://cloud.cherryai.com')
    const failure = await fetch(`http://127.0.0.1:${receiver.port}/cloud-auth/callback?error=access_denied&state=s`, {
      redirect: 'manual'
    })
    expect(failure.headers.get('location')).toBe('https://cloud.cherryai.com/login/complete#desktop_result=failure')
  })

  it('sends the browser to the completion page of the Cloud the sign-in entered', async () => {
    const callback = vi.fn(async (): Promise<void> => {
      receiver?.setCompletionOrigin('https://cloud.cherryai.com.cn')
    })
    receiver = await CherryCloudLoopbackCallback.open(callback, 'https://cloud.cherryai.com')

    const response = await fetch(`http://127.0.0.1:${receiver.port}/cloud-auth/callback?code=code&state=state`, {
      redirect: 'manual'
    })

    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('https://cloud.cherryai.com.cn/login/complete#desktop_result=success')
  })
})
