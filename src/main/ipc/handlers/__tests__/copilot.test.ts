import { beforeEach, describe, expect, it, vi } from 'vitest'

const { copilotService } = vi.hoisted(() => ({
  copilotService: {
    getAuthMessage: vi.fn(),
    getCopilotToken: vi.fn(),
    saveCopilotToken: vi.fn(),
    getToken: vi.fn(),
    logout: vi.fn(),
    getUser: vi.fn()
  }
}))
vi.mock('@main/services/CopilotService', () => ({ copilotService }))

import { copilotHandlers } from '../copilot'

const ctx = { senderId: 'w1' }
const headers = { 'editor-version': 'vscode/1.0' }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('copilotHandlers', () => {
  it('get_copilot_token polls with the device code and the custom headers and returns the access token', async () => {
    const result = { access_token: 'gho_access' }
    copilotService.getCopilotToken.mockResolvedValue(result)

    await expect(copilotHandlers['copilot.get_copilot_token']({ deviceCode: 'device-1', headers }, ctx)).resolves.toBe(
      result
    )
    expect(copilotService.getCopilotToken).toHaveBeenCalledWith('device-1', headers)
  })

  it('save_copilot_token and get_user hand the GitHub access token to the service', async () => {
    const user = { login: 'octocat', avatar: 'https://avatars.example/octocat' }
    copilotService.getUser.mockResolvedValue(user)

    await copilotHandlers['copilot.save_copilot_token']({ accessToken: 'gho_access' }, ctx)
    await expect(copilotHandlers['copilot.get_user']({ accessToken: 'gho_access' }, ctx)).resolves.toBe(user)

    expect(copilotService.saveCopilotToken).toHaveBeenCalledWith('gho_access')
    expect(copilotService.getUser).toHaveBeenCalledWith('gho_access')
  })

  it('get_auth_message and get_token forward the custom headers and return the service result', async () => {
    const auth = {
      device_code: 'device-1',
      user_code: 'ABCD-1234',
      verification_uri: 'https://github.com/login/device'
    }
    const token = { token: 'copilot-session' }
    copilotService.getAuthMessage.mockResolvedValue(auth)
    copilotService.getToken.mockResolvedValue(token)

    await expect(copilotHandlers['copilot.get_auth_message']({ headers }, ctx)).resolves.toBe(auth)
    await expect(copilotHandlers['copilot.get_token']({ headers }, ctx)).resolves.toBe(token)

    expect(copilotService.getAuthMessage).toHaveBeenCalledWith(headers)
    expect(copilotService.getToken).toHaveBeenCalledWith(headers)
  })
})
