import { beforeEach, describe, expect, it, vi } from 'vitest'

type MockGoogleAuthOptions = {
  credentials: {
    private_key: string
    client_email: string
  }
  projectId: string
  scopes: string[]
}

const { googleAuthCtorMock, getRequestHeadersMock, getAccessTokenMock } = vi.hoisted(() => {
  const getRequestHeadersMock = vi.fn()
  const getAccessTokenMock = vi.fn()
  const googleAuthCtorMock = vi.fn()
  return { googleAuthCtorMock, getRequestHeadersMock, getAccessTokenMock }
})

vi.mock('google-auth-library', () => ({
  GoogleAuth: class MockGoogleAuth {
    private readonly options: MockGoogleAuthOptions

    constructor(options: MockGoogleAuthOptions) {
      this.options = options
      googleAuthCtorMock(options)
    }

    getRequestHeaders() {
      return getRequestHeadersMock(this.options)
    }

    getAccessToken() {
      return getAccessTokenMock(this.options)
    }
  }
}))

import { VertexAiService } from '../VertexAiService'

const KEY_A = '-----BEGIN PRIVATE KEY-----\nQUFBQUFBQUFBQUFB\n-----END PRIVATE KEY-----'
const KEY_A_ESCAPED = '-----BEGIN PRIVATE KEY-----\\nQUFBQUFBQUFBQUFB\\n-----END PRIVATE KEY-----'
const KEY_B = '-----BEGIN PRIVATE KEY-----\nQkJCQkJCQkJCQkJC\n-----END PRIVATE KEY-----'

describe('VertexAiService', () => {
  let service: VertexAiService

  beforeEach(() => {
    service = new VertexAiService()
    googleAuthCtorMock.mockReset()
    getRequestHeadersMock.mockReset()
    getAccessTokenMock.mockReset()
  })

  it('reuses the cached GoogleAuth client when projectId, clientEmail, and normalized privateKey match', async () => {
    getRequestHeadersMock.mockImplementation(async (opts: MockGoogleAuthOptions) => ({
      Authorization: `Bearer ${opts.credentials.private_key.includes('QUFB') ? 'token-a' : 'other'}`
    }))

    const first = await service.getAuthHeaders({
      projectId: 'my-proj',
      serviceAccount: { clientEmail: 'svc@my-proj.iam.gserviceaccount.com', privateKey: KEY_A }
    })
    const second = await service.getAuthHeaders({
      projectId: 'my-proj',
      serviceAccount: { clientEmail: 'svc@my-proj.iam.gserviceaccount.com', privateKey: KEY_A_ESCAPED }
    })

    expect(first).toEqual({ Authorization: 'Bearer token-a' })
    expect(second).toEqual({ Authorization: 'Bearer token-a' })
    expect(googleAuthCtorMock).toHaveBeenCalledTimes(1)
  })

  it('replaces the cached GoogleAuth client when privateKey rotates for getAuthHeaders', async () => {
    getRequestHeadersMock.mockImplementation(async (opts: MockGoogleAuthOptions) => ({
      Authorization: opts.credentials.private_key.includes('QkJC') ? 'Bearer token-b' : 'Bearer token-a'
    }))

    const first = await service.getAuthHeaders({
      projectId: 'my-proj',
      serviceAccount: { clientEmail: 'svc@my-proj.iam.gserviceaccount.com', privateKey: KEY_A }
    })
    const rotated = await service.getAuthHeaders({
      projectId: 'my-proj',
      serviceAccount: { clientEmail: 'svc@my-proj.iam.gserviceaccount.com', privateKey: KEY_B }
    })

    expect(first).toEqual({ Authorization: 'Bearer token-a' })
    expect(rotated).toEqual({ Authorization: 'Bearer token-b' })
    expect(googleAuthCtorMock).toHaveBeenCalledTimes(2)
    expect((service as unknown as { authClients: Map<string, unknown> }).authClients.size).toBe(1)
  })

  it('replaces the cached GoogleAuth client when privateKey rotates for getAccessToken', async () => {
    getAccessTokenMock.mockImplementation(async (opts: MockGoogleAuthOptions) =>
      opts.credentials.private_key.includes('QkJC') ? 'access-b' : 'access-a'
    )

    const first = await service.getAccessToken({
      projectId: 'my-proj',
      serviceAccount: { clientEmail: 'svc@my-proj.iam.gserviceaccount.com', privateKey: KEY_A }
    })
    const rotated = await service.getAccessToken({
      projectId: 'my-proj',
      serviceAccount: { clientEmail: 'svc@my-proj.iam.gserviceaccount.com', privateKey: KEY_B }
    })

    expect(first).toBe('access-a')
    expect(rotated).toBe('access-b')
    expect(googleAuthCtorMock).toHaveBeenCalledTimes(2)
  })

  it('evicts the cached GoogleAuth client when getAccessToken fails', async () => {
    getAccessTokenMock.mockRejectedValueOnce(new Error('invalid_grant')).mockResolvedValueOnce('recovered-token')

    await expect(
      service.getAccessToken({
        projectId: 'my-proj',
        serviceAccount: { clientEmail: 'svc@my-proj.iam.gserviceaccount.com', privateKey: KEY_A }
      })
    ).rejects.toThrow('invalid_grant')

    const recovered = await service.getAccessToken({
      projectId: 'my-proj',
      serviceAccount: { clientEmail: 'svc@my-proj.iam.gserviceaccount.com', privateKey: KEY_A }
    })

    expect(recovered).toBe('recovered-token')
    expect(googleAuthCtorMock).toHaveBeenCalledTimes(2)
  })

  it('evicts only the matching project and account in clearAuthCache', async () => {
    getAccessTokenMock.mockResolvedValue('tok')

    await service.getAccessToken({
      projectId: 'my-proj',
      serviceAccount: { clientEmail: 'a@example.com', privateKey: KEY_A }
    })
    await service.getAccessToken({
      projectId: 'my-proj',
      serviceAccount: { clientEmail: 'b@example.com', privateKey: KEY_A }
    })
    await service.getAccessToken({
      projectId: 'my-proj-2',
      serviceAccount: { clientEmail: 'c@example.com', privateKey: KEY_A }
    })
    expect(googleAuthCtorMock).toHaveBeenCalledTimes(3)

    service.clearAuthCache('my-proj', 'a@example.com')
    await service.getAccessToken({
      projectId: 'my-proj',
      serviceAccount: { clientEmail: 'a@example.com', privateKey: KEY_A }
    })
    await service.getAccessToken({
      projectId: 'my-proj',
      serviceAccount: { clientEmail: 'b@example.com', privateKey: KEY_A }
    })
    expect(googleAuthCtorMock).toHaveBeenCalledTimes(4)

    service.clearAuthCache('my-proj')
    await service.getAccessToken({
      projectId: 'my-proj',
      serviceAccount: { clientEmail: 'b@example.com', privateKey: KEY_A }
    })
    await service.getAccessToken({
      projectId: 'my-proj-2',
      serviceAccount: { clientEmail: 'c@example.com', privateKey: KEY_A }
    })
    expect(googleAuthCtorMock).toHaveBeenCalledTimes(5)
  })
})
