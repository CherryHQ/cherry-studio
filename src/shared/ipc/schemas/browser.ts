import * as z from 'zod'

import type { BrowserCursorState } from '../../types/browserCursor'
import type { BrowserPopoutSecurityProfile } from '../../types/subWindow'
import { type WebviewAnnotation, WebviewAnnotationSchema } from '../../types/webviewAnnotation'
import { WebviewSecurityProfile } from '../../utils/webviewSecurity'
import { defineRoute } from '../define'
import { BrowserImportOptionsSchema, BrowserImportResultSchema, BrowserImportSourceSchema } from './browserImport'

const BrowserPopoutScopeSchema = z.enum(['agent', 'topic'])
const BrowserPopoutProfileSchema = z.enum([
  WebviewSecurityProfile.AgentBrowser,
  WebviewSecurityProfile.AgentDevPreview,
  WebviewSecurityProfile.AgentHtmlArtifact
])

const BrowserPopoutShareResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('delivered') }),
  z.strictObject({
    status: z.literal('unavailable'),
    reason: z.enum(['target_unavailable', 'guest_unavailable', 'screenshot_disabled'])
  })
])

export const browserRequestSchemas = {
  'browser.import.sources': defineRoute({ input: z.void(), output: z.array(BrowserImportSourceSchema) }),
  'browser.import.run': defineRoute({ input: BrowserImportOptionsSchema, output: BrowserImportResultSchema }),
  'browser.data.clear': defineRoute({
    input: z.strictObject({ kind: z.enum(['site_data', 'cache', 'history']) }),
    output: z.void()
  }),
  'browser.pane.attach': defineRoute({
    input: z.strictObject({
      sessionId: z.uuid(),
      scope: z.enum(['agent', 'topic']).optional(),
      pageId: z.uuid(),
      webviewId: z.number().int().positive()
    }),
    output: z.strictObject({ tabId: z.uuid() })
  }),
  'browser.cursor.present': defineRoute({
    input: z.strictObject({
      sessionId: z.uuid(),
      scope: z.enum(['agent', 'topic']).optional(),
      tabId: z.uuid(),
      presented: z.boolean()
    }),
    output: z.void()
  }),
  'browser.cursor.arrive': defineRoute({
    input: z.strictObject({
      sessionId: z.uuid(),
      scope: z.enum(['agent', 'topic']).optional(),
      tabId: z.uuid(),
      documentId: z.string().min(1),
      sequence: z.number().int().positive()
    }),
    output: z.void()
  }),
  'browser.pane.detach': defineRoute({
    input: z.strictObject({ sessionId: z.uuid(), scope: z.enum(['agent', 'topic']).optional(), tabId: z.uuid() }),
    output: z.void()
  }),
  'browser.popout.open': defineRoute({
    input: z.strictObject({
      scope: BrowserPopoutScopeSchema,
      sessionId: z.string().min(1),
      pageId: z.string().min(1),
      url: z.string().min(1),
      title: z.string().max(512).optional(),
      securityProfile: BrowserPopoutProfileSchema,
      previewKey: z.string().min(1).max(512).optional(),
      webviewId: z.number().int().positive().optional()
    }),
    output: z.strictObject({ windowId: z.string().min(1), reused: z.boolean() })
  }),
  'browser.popout.redock': defineRoute({
    input: z.strictObject({ focusSource: z.boolean() }),
    output: z.void()
  }),
  'browser.popout.share': defineRoute({
    input: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('annotation'),
        updated: z.boolean(),
        annotation: WebviewAnnotationSchema,
        page: z.strictObject({ url: z.string().max(4096), title: z.string().max(512) })
      }),
      z.strictObject({ kind: z.literal('screenshot') })
    ]),
    output: BrowserPopoutShareResultSchema
  }),
  'browser.input.focused': defineRoute({
    input: z.strictObject({
      sessionId: z.uuid(),
      scope: z.enum(['agent', 'topic']).optional(),
      tabId: z.uuid(),
      requestId: z.uuid(),
      status: z.enum(['focused', 'background', 'unavailable'])
    }),
    output: z.void()
  })
}

export type BrowserEventSchemas = {
  'browser.popout.redocked': {
    scope: 'agent' | 'topic'
    sessionId: string
    pageId: string
    url: string
    title?: string
    securityProfile: BrowserPopoutSecurityProfile
    previewKey?: string
    focusSource: boolean
  }
  'browser.popout.shared': {
    scope: 'agent' | 'topic'
    sessionId: string
    payload:
      | { kind: 'quote'; text: string }
      | {
          kind: 'annotation'
          updated: boolean
          annotation: WebviewAnnotation
          page: { url: string; title: string }
        }
  }
  'browser.input.focus_requested': {
    sessionId: string
    scope: 'agent' | 'topic'
    tabId: string
    requestId: string
    expiresAt: number
  }
  'browser.cursor.state': BrowserCursorState
  'browser.guest.ensure_requested': {
    sessionId: string
    scope?: 'agent' | 'topic'
    url?: string
    pageId: string
    action: 'create' | 'navigate'
    activate: boolean
  }
  'browser.pane.open_requested': { sessionId: string; scope?: 'agent' | 'topic'; url?: string; pageId?: string }
  'browser.page.execution': {
    sessionId: string
    scope: 'agent' | 'topic'
    pageId: string
    tabId: string
    executing: boolean
    webviewId: number
  }
}
