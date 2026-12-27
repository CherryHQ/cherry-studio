import * as z from 'zod'

import type { BrowserCursorState } from '../../types/browserCursor'
import { defineRoute } from '../define'
import { BrowserImportOptionsSchema, BrowserImportResultSchema, BrowserImportSourceSchema } from './browserImport'

export const BrowserSecurityLevelSchema = z.enum(['none', 'secure', 'warning', 'dangerous'])

export const BrowserCertStatusFlagSchema = z.enum([
  'common-name-invalid',
  'date-invalid',
  'authority-invalid',
  'revoked',
  'weak-signature',
  'weak-key',
  'pinned-key-missing',
  'unknown'
])

export const BrowserMaliciousContentStatusSchema = z.enum(['none', 'malware', 'phishing', 'unwanted', 'billing'])

export const BrowserCertificateSummarySchema = z.object({
  subjectName: z.string(),
  issuerName: z.string(),
  validStart: z.number(),
  validExpiry: z.number(),
  fingerprint: z.string()
})

export const BrowserSecurityStateSchema = z.object({
  level: BrowserSecurityLevelSchema,
  schemeIsCryptographic: z.boolean(),
  certStatus: z.array(BrowserCertStatusFlagSchema),
  displayedMixedContent: z.boolean(),
  ranMixedContent: z.boolean(),
  maliciousContentStatus: BrowserMaliciousContentStatusSchema,
  certificate: BrowserCertificateSummarySchema.optional()
})

export const BrowserDownloadStateSchema = z.enum(['progressing', 'completed', 'cancelled', 'interrupted'])

export const BrowserDownloadSummarySchema = z.object({
  downloadId: z.string().min(1),
  guid: z.string(),
  url: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  savedPath: z.string(),
  state: BrowserDownloadStateSchema,
  totalBytes: z.number().int().nonnegative(),
  receivedBytes: z.number().int().nonnegative(),
  dangerType: z.string(),
  insecureStatus: z.string(),
  sha256: z.string()
})

export const BrowserHistoryItemSchema = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string(),
  lastVisitTime: z.number(),
  visitCount: z.number().int().nonnegative(),
  typedCount: z.number().int().nonnegative(),
  favicon: z.string().optional()
})

export const BrowserSiteCookieSchema = z.object({
  name: z.string(),
  domain: z.string(),
  path: z.string(),
  secure: z.boolean(),
  httpOnly: z.boolean(),
  session: z.boolean(),
  expirationDate: z.number().optional()
})

export const BrowserSiteDataSummarySchema = z.object({
  origin: z.string(),
  cookieCount: z.number().int().nonnegative(),
  cookies: z.array(BrowserSiteCookieSchema)
})

export const BrowserSitePermissionKeySchema = z.enum([
  'clipboard',
  'notifications',
  'geolocation',
  'camera',
  'microphone'
])

export const BrowserSitePermissionDecisionSchema = z.enum(['allow', 'block', 'default'])

export const BrowserSitePermissionItemSchema = z.object({
  permission: BrowserSitePermissionKeySchema,
  decision: BrowserSitePermissionDecisionSchema
})

export const BrowserSitePermissionsSummarySchema = z.object({
  origin: z.string(),
  permissions: z.array(BrowserSitePermissionItemSchema)
})

export const BrowserPermissionPromptSchema = z.object({
  requestId: z.string().min(1),
  webviewId: z.number().int().positive(),
  origin: z.string().min(1),
  permissions: z.array(BrowserSitePermissionKeySchema).min(1)
})

export const BrowserDownloadApprovalRequestSchema = z.object({
  approvalId: z.string().min(1),
  url: z.string().min(1),
  filename: z.string().min(1),
  mimeType: z.string(),
  totalBytes: z.number().int().nonnegative(),
  sourceUrl: z.string().optional(),
  reason: z.string().min(1),
  webContentsId: z.number().int().positive().optional()
})

export type BrowserSecurityState = z.infer<typeof BrowserSecurityStateSchema>
export type BrowserDownloadSummary = z.infer<typeof BrowserDownloadSummarySchema>
export type BrowserHistoryItem = z.infer<typeof BrowserHistoryItemSchema>
export type BrowserSiteCookie = z.infer<typeof BrowserSiteCookieSchema>
export type BrowserSiteDataSummary = z.infer<typeof BrowserSiteDataSummarySchema>
export type BrowserSitePermissionKey = z.infer<typeof BrowserSitePermissionKeySchema>
export type BrowserSitePermissionDecision = z.infer<typeof BrowserSitePermissionDecisionSchema>
export type BrowserSitePermissionItem = z.infer<typeof BrowserSitePermissionItemSchema>
export type BrowserSitePermissionsSummary = z.infer<typeof BrowserSitePermissionsSummarySchema>
export type BrowserPermissionPrompt = z.infer<typeof BrowserPermissionPromptSchema>
export type BrowserDownloadApprovalRequest = z.infer<typeof BrowserDownloadApprovalRequestSchema>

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
  'browser.input.focused': defineRoute({
    input: z.strictObject({
      sessionId: z.uuid(),
      scope: z.enum(['agent', 'topic']).optional(),
      tabId: z.uuid(),
      requestId: z.uuid(),
      status: z.enum(['focused', 'background', 'unavailable'])
    }),
    output: z.void()
  }),
  'browser.security.get': defineRoute({
    input: z.strictObject({ webviewId: z.number().int().positive() }),
    output: BrowserSecurityStateSchema.nullable()
  }),
  'browser.security.show_certificate': defineRoute({
    input: z.strictObject({ webviewId: z.number().int().positive() }),
    output: z.strictObject({ shown: z.boolean() })
  }),
  'browser.site_data.get': defineRoute({
    input: z.strictObject({ webviewId: z.number().int().positive() }),
    output: BrowserSiteDataSummarySchema.nullable()
  }),
  'browser.site_data.clear': defineRoute({
    input: z.strictObject({ webviewId: z.number().int().positive() }),
    output: z.strictObject({ cleared: z.boolean(), origin: z.string().nullable() })
  }),
  'browser.permissions.get': defineRoute({
    input: z.strictObject({ webviewId: z.number().int().positive() }),
    output: BrowserSitePermissionsSummarySchema.nullable()
  }),
  'browser.permissions.set': defineRoute({
    input: z.strictObject({
      webviewId: z.number().int().positive(),
      permission: BrowserSitePermissionKeySchema,
      decision: BrowserSitePermissionDecisionSchema
    }),
    output: BrowserSitePermissionsSummarySchema.nullable()
  }),
  'browser.permissions.reset': defineRoute({
    input: z.strictObject({ webviewId: z.number().int().positive() }),
    output: BrowserSitePermissionsSummarySchema.nullable()
  }),
  'browser.permissions.respond': defineRoute({
    input: z.strictObject({
      requestId: z.string().min(1),
      decision: z.enum(['allow', 'block', 'dismiss'])
    }),
    output: z.strictObject({ handled: z.boolean() })
  }),
  'browser.permissions.pending': defineRoute({
    input: z.strictObject({ webviewId: z.number().int().positive() }),
    output: z.array(BrowserPermissionPromptSchema)
  }),
  'browser.downloads.approvals.list': defineRoute({
    input: z.void(),
    output: z.array(BrowserDownloadApprovalRequestSchema)
  }),
  'browser.downloads.approvals.respond': defineRoute({
    input: z.strictObject({
      approvalId: z.string().min(1),
      approved: z.boolean()
    }),
    output: z.strictObject({ handled: z.boolean() })
  }),
  'browser.downloads.list': defineRoute({
    input: z.strictObject({ webviewId: z.number().int().positive().optional() }),
    output: z.array(BrowserDownloadSummarySchema)
  }),
  'browser.downloads.cancel': defineRoute({
    input: z.strictObject({ downloadId: z.string().min(1) }),
    output: z.strictObject({ cancelled: z.boolean() })
  }),
  'browser.downloads.open': defineRoute({
    input: z.strictObject({ downloadId: z.string().min(1) }),
    output: z.strictObject({ opened: z.boolean() })
  }),
  'browser.downloads.show_in_folder': defineRoute({
    input: z.strictObject({ downloadId: z.string().min(1) }),
    output: z.strictObject({ shown: z.boolean() })
  }),
  'browser.downloads.clear': defineRoute({
    input: z.void(),
    output: z.strictObject({ cleared: z.number().int().nonnegative() })
  }),
  'browser.history.autocomplete': defineRoute({
    input: z.strictObject({
      prefix: z.string(),
      limit: z.number().int().min(1).max(50).optional()
    }),
    output: z.array(BrowserHistoryItemSchema)
  })
}

export type BrowserEventSchemas = {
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
  'browser.security.state': {
    webviewId: number
    state: BrowserSecurityState
  }
  'browser.downloads.updated': {
    downloads: BrowserDownloadSummary[]
  }
  'browser.downloads.approvals_changed': {
    approvals: BrowserDownloadApprovalRequest[]
  }
  'browser.permissions.prompt': BrowserPermissionPrompt
  'browser.permissions.prompt_cleared': {
    requestId: string
    webviewId: number
  }
  'browser.page.execution': {
    sessionId: string
    scope: 'agent' | 'topic'
    pageId: string
    tabId: string
    executing: boolean
    webviewId: number
  }
}
