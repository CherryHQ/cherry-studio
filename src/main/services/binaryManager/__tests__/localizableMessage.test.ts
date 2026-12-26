import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getLocale: () => 'en-US' }
}))

vi.mock('@application', () => ({
  application: { get: () => ({ get: () => undefined }) }
}))

import { renderLocalizableMessage } from '../localizableMessage'

describe('renderLocalizableMessage', () => {
  const detail = {
    key: 'binary.verification.after_install',
    params: { name: 'fd', reason: { key: 'binary.verification.no_runnable_shim' } }
  }

  it('renders the stored key with nested message params in the current language', () => {
    expect(renderLocalizableMessage(detail)).toBe(
      'Tool installed but not runnable: fd. No executable shim could be resolved to a runnable target'
    )
  })

  it('renders in the requested language, so a language switch rewords the recorded failure', () => {
    expect(renderLocalizableMessage(detail, 'zh-CN')).toBe(
      '工具已安装但无法运行：fd。无法将任何可执行垫片解析为可运行的目标'
    )
  })
})
