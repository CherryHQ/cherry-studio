import { beforeEach, describe, expect, it, vi } from 'vitest'

// Mock i18n before importing the module
vi.mock('@renderer/i18n/resolver', () => ({
  default: {
    t: vi.fn((key: string) => {
      const translations: Record<string, string> = {
        'common.chat': '聊天',
        'agent.session.group.conversation': '对话',
        'agent.sidebar_title': '任务',
        'title.work': '工作',
        'title.paintings': '绘画',
        'extensions.title': '扩展',
        'title.translate': '翻译',
        'title.apps': '小程序',
        'title.knowledge': '知识库',
        'title.files': '文件',
        'title.code': 'Code',
        'code.api_gateway.title': '统一网关',
        'deviceConnections.title': '手机遥控电脑',
        'title.notes': '笔记',
        'settings.about.releases.title': '更新日志',
        'settings.data.trash.title': '归档',
        'settings.usage.title': '用量',
        'title.settings': '设置'
      }
      return translations[key] || key
    })
  }
}))

import { getSidebarIconLabelKey } from '@renderer/i18n/label'

import { getDefaultRouteTitle, getRouteTitleKey, isTopLevelRoute } from '../routeTitle'

describe('routeTitle', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('names the mini app tab like its sidebar entry', () => {
    expect(getRouteTitleKey('/app/mini-app')).toBe(getSidebarIconLabelKey('mini_app'))
  })

  it('names the Extensions Center tab like its sidebar entry', () => {
    expect(getRouteTitleKey('/app/marketplace')).toBe(getSidebarIconLabelKey('marketplace'))
    expect(getRouteTitleKey('/app/marketplace/plugins')).toBe('extensions.title')
    expect(getDefaultRouteTitle('/app/marketplace')).toBe('扩展')
    expect(isTopLevelRoute('/app/marketplace')).toBe(true)
  })

  it('localizes the gateway tab title', () => {
    expect(getRouteTitleKey('/app/api-gateway')).toBe('code.api_gateway.title')
    expect(getDefaultRouteTitle('/app/api-gateway')).toBe('统一网关')
    expect(isTopLevelRoute('/app/api-gateway')).toBe(true)
  })

  it('names the phone remote tab like its sidebar entry', () => {
    expect(getRouteTitleKey('/app/phone-remote')).toBe('deviceConnections.title')
    expect(getDefaultRouteTitle('/app/phone-remote')).toBe('手机遥控电脑')
    expect(isTopLevelRoute('/app/phone-remote')).toBe(true)
  })

  it('localizes the top-level Archive tab', () => {
    expect(getRouteTitleKey('/app/archive')).toBe('settings.data.trash.title')
    expect(getDefaultRouteTitle('/app/archive')).toBe('归档')
    expect(isTopLevelRoute('/app/archive')).toBe(true)
  })

  it('localizes the usage app tab title', () => {
    expect(getRouteTitleKey('/app/usage')).toBe('settings.usage.title')
    expect(getDefaultRouteTitle('/app/usage')).toBe('用量')
    expect(isTopLevelRoute('/app/usage')).toBe(true)
  })

  describe('getDefaultRouteTitle', () => {
    describe('unknown routes', () => {
      it('should return last segment for unknown routes', () => {
        expect(getDefaultRouteTitle('/unknown')).toBe('unknown')
        expect(getDefaultRouteTitle('/app/openclaw')).toBe('openclaw')
        expect(getDefaultRouteTitle('/foo/bar/baz')).toBe('baz')
      })

      it('should return pathname for root-like unknown routes', () => {
        expect(getDefaultRouteTitle('/x')).toBe('x')
      })
    })

    describe('edge cases', () => {
      it('should reject double slashes (protocol-relative URL)', () => {
        // '//chat' is a protocol-relative URL, so 'chat' parses as the host,
        // not an app-route path. parseAppRouteUrl rejects it and the title
        // falls back to the empty string.
        expect(getDefaultRouteTitle('//chat')).toBe('')
      })
    })
  })

  describe('getRouteTitleKey', () => {
    describe('unknown routes', () => {
      it('should return undefined for unknown routes', () => {
        expect(getRouteTitleKey('/unknown')).toBeUndefined()
        expect(getRouteTitleKey('/app/openclaw')).toBeUndefined()
        expect(getRouteTitleKey('/foo/bar')).toBeUndefined()
      })
    })
  })

  describe('isTopLevelRoute', () => {
    it('returns true only for bare top-level route tabs', () => {
      expect(isTopLevelRoute('/app/chat')).toBe(true)
      expect(isTopLevelRoute('/app/agents')).toBe(true)
      expect(isTopLevelRoute('/app/release-notes')).toBe(true)
      expect(isTopLevelRoute('/app/chat?topicId=123')).toBe(false)
      expect(isTopLevelRoute('/app/agents#session')).toBe(false)
      expect(isTopLevelRoute('/app/chat/topic-123')).toBe(false)
    })
  })
})
