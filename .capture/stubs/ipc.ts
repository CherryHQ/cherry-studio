export const ipcApi = {
  request: async (channel: string) => {
    const q = new URLSearchParams(location.search)
    if (channel === 'oauth.has_token') return true
    if (channel === 'cherryin.get_balance') {
      if (q.get('fail') === '1') throw new Error('refresh token expired')
      return { balance: 42.17, profile: { displayName: 'Page', email: 'page@example.com', group: 'default' } }
    }
    throw new Error('unexpected channel: ' + channel)
  }
}
