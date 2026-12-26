import { it, expect } from 'vitest'

import { applyChannelDraftUpdates, toAgentChannelDraft } from '../channelDraft'
it('allows clearing optional Feishu encryption while drafting', () => {
  const draft = applyChannelDraftUpdates(
    {
      id: 'local',
      name: 'Feishu',
      type: 'feishu',
      isActive: true,
      config: { app_id: 'id', app_secret: 'secret', verification_token: '', domain: 'feishu', encrypt_key: 'optional' }
    },
    { configPatch: { encrypt_key: null } }
  )
  expect(toAgentChannelDraft(draft, [])?.config).toMatchObject({ encrypt_key: '' })
})
it('requires a secret to activate DingTalk after clear', () => {
  const draft = applyChannelDraftUpdates(
    {
      id: 'local',
      name: 'DingTalk',
      type: 'dingtalk',
      isActive: true,
      config: {
        client_id: 'id',
        robot_code: 'code',
        client_secret: 'secret',
        allowed_chat_ids: [],
        allowed_user_ids: []
      }
    },
    { configPatch: { client_secret: null } }
  )
  expect(toAgentChannelDraft({ ...draft, isActive: false }, [])).not.toBeNull()
  expect(toAgentChannelDraft(draft, [])).toBeNull()
})
