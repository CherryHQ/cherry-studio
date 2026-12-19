import { randomUUID } from 'node:crypto'

import { session as electronSession } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import { getWebviewPartition, WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import { selectOption } from './actions/forms'
import { pressKey, typeText } from './actions/keyboard'
import { click, hover, scroll } from './actions/mouse'
import { settleAction } from './actions/settle'
import type { BrowserController } from './mcp/browserController'
import { getWebContentsSecurityState } from './native/nativeSecurityAdapter'
import { BrowserSessionError } from './session/BrowserSessionError'
import { sanitizeSnapshotUrl } from './snapshot/serializeSnapshot'

const ref = z.string().min(1)
const schemas = {
  getTab: z.object({}).strict(),
  listTabs: z.object({}).strict(),
  newTab: z.object({ url: z.string().min(1) }).strict(),
  getAXState: z.object({ scope: ref.optional(), maxChars: z.number().int().min(256).max(40_000).optional() }).strict(),
  getScreenshot: z
    .object({ ref: ref.optional(), fullPage: z.boolean().optional(), cursor: z.string().optional() })
    .strict()
    .refine((value) => !(value.ref && value.fullPage)),
  goto: z.object({ url: z.string().min(1) }).strict(),
  evaluate: z.object({ code: z.string().min(1).max(64_000) }).strict(),
  goBack: z.object({}).strict(),
  goForward: z.object({}).strict(),
  listWebTools: z.object({}).strict(),
  callWebTool: z.object({ toolId: ref, args: z.record(z.string(), z.unknown()).default({}) }).strict(),
  getConsoleMessages: z
    .object({ level: z.enum(['error', 'warning', 'all']).default('all'), clear: z.boolean().default(false) })
    .strict(),
  getNetworkRequests: z.object({ clear: z.boolean().default(false) }).strict(),
  waitFor: z
    .object({
      text: z.string().optional(),
      ref: ref.optional(),
      gone: z.boolean().default(false),
      timeoutMs: z.number().int().min(1).max(30_000).default(10_000)
    })
    .strict()
    .refine((value) => value.ref !== undefined || value.text !== undefined),
  click: z
    .object({
      ref,
      button: z.enum(['left', 'right', 'middle']).default('left'),
      count: z.number().int().min(1).max(3).default(1)
    })
    .strict(),
  hover: z.object({ ref }).strict(),
  type: z
    .object({ ref, text: z.string(), clear: z.boolean().default(true), submit: z.boolean().default(false) })
    .strict(),
  pressKey: z.object({ key: ref }).strict(),
  scroll: z.object({ ref: ref.optional(), pages: z.number().default(1) }).strict(),
  selectOption: z.object({ ref, values: z.array(z.string()).min(1) }).strict(),
  find: z
    .object({ role: ref.optional(), name: ref.optional() })
    .strict()
    .refine((value) => value.role || value.name),
  handleDialog: z.object({ accept: z.boolean(), promptText: z.string().optional() }).strict(),
  listSavedCredentials: z.object({ origin: z.string().min(1).optional() }).strict(),
  fillCredential: z
    .object({
      credentialId: z.string().min(1),
      frameId: z.union([z.number().int(), z.tuple([z.number().int(), z.number().int()])]).optional(),
      processId: z.number().int().optional(),
      submit: z.boolean().optional()
    })
    .strict()
}

export interface BrowserAutomationResult {
  value: Record<string, unknown>
  observation?: boolean
  images?: { data: string; mimeType: string }[]
}

const DANGEROUS_BLOCKED_OPERATIONS = new Set([
  'evaluate',
  'click',
  'type',
  'pressKey',
  'selectOption',
  'handleDialog',
  'callWebTool',
  'fillCredential'
])

function resolvePasswordManager(controller: BrowserController) {
  if (controller.getPasswordManager) return controller.getPasswordManager()
  try {
    return application.get('BrowserSessionService').passwords
  } catch {
    return undefined
  }
}

function getHttpOriginFromUrl(rawUrl: string): string | undefined {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined
  } catch {
    return undefined
  }
}

function assertAgentBrowserPartition(guest: Electron.WebContents): void {
  const ordinary = electronSession.fromPartition(getWebviewPartition(WebviewSecurityProfile.AgentBrowser))
  if (guest.isDestroyed() || guest.session !== ordinary) {
    throw new BrowserSessionError('not_allowed')
  }
}

export async function executeBrowserOperation(
  controller: BrowserController,
  name: string,
  args: Record<string, unknown>,
  tabId: string | undefined,
  signal: AbortSignal
): Promise<BrowserAutomationResult> {
  if (!Object.hasOwn(schemas, name)) throw new BrowserSessionError('not_allowed')
  schemas[name as keyof typeof schemas].parse(args)
  if (name === 'listTabs') return { value: { tabs: await controller.listTabs() } }
  if (name === 'newTab')
    return { value: await controller.open(schemas.newTab.parse(args).url, 10_000, false, true, true, signal) }
  const target = await controller.getSession(false, tabId)
  const options = {
    deadline: Date.now() + 30_000,
    signal: AbortSignal.any([signal, ...(target.signal ? [target.signal] : [])]),
    pointer: target.pointer,
    focusInput: target.focusInput
  }
  const session = target.session
  if (DANGEROUS_BLOCKED_OPERATIONS.has(name) && getWebContentsSecurityState(session.guest).level === 'dangerous') {
    throw new BrowserSessionError('unsafe_page')
  }
  if (name === 'evaluate') {
    const passwordManager = resolvePasswordManager(controller)
    if (passwordManager?.isGuestCredentialPopulated(session.guest)) {
      throw new BrowserSessionError('not_allowed')
    }
    return {
      value: {
        result: await controller.execute(schemas.evaluate.parse(args).code, 5000, false, target.tabId, options.signal)
      }
    }
  }
  if (name === 'listSavedCredentials') {
    assertAgentBrowserPartition(session.guest)
    const passwordManager = resolvePasswordManager(controller)
    if (!passwordManager) {
      return { value: { supported: false, credentials: [] } }
    }
    const input = schemas.listSavedCredentials.parse(args)
    const effectiveOrigin = input.origin?.trim() || getHttpOriginFromUrl(session.guest.getURL())
    if (!effectiveOrigin) {
      return { value: { supported: passwordManager.isSupported, credentials: [] } }
    }
    const { supported, credentials } = await passwordManager.listSummaries(effectiveOrigin)
    return {
      value: {
        supported,
        credentials: credentials
          .filter((item) => !item.blockedByUser)
          .map((item) => ({
            id: item.id,
            origin: item.origin,
            username: item.username,
            ...(item.displayName ? { displayName: item.displayName } : {}),
            createdAt: item.createdAt,
            ...(item.lastUsedAt !== undefined ? { lastUsedAt: item.lastUsedAt } : {})
          }))
      }
    }
  }
  if (name === 'fillCredential') {
    assertAgentBrowserPartition(session.guest)
    const passwordManager = resolvePasswordManager(controller)
    if (!passwordManager) {
      throw new BrowserSessionError('not_allowed')
    }
    const input = schemas.fillCredential.parse(args)
    const origin = getHttpOriginFromUrl(session.guest.getURL()) ?? ''
    if (!origin) {
      return { value: { filled: false, reason: 'insecure_context' } }
    }
    const { credentials } = await passwordManager.listSummaries(origin)
    const matched = credentials.find((item) => item.id === input.credentialId)
    const approved = controller.requestCredentialApproval
      ? await controller.requestCredentialApproval({
          webContentsId: session.guest.id,
          origin,
          credentialId: input.credentialId,
          ...(matched?.username ? { username: matched.username } : {}),
          signal: options.signal
        })
      : false
    if (!approved) {
      throw new BrowserSessionError('approval_required')
    }
    const outcome = await passwordManager.fillSavedCredentialForAgent(session.guest, {
      credentialId: input.credentialId,
      frameId: input.frameId,
      processId: input.processId,
      submit: input.submit
    })
    return {
      value: outcome.reason ? { filled: outcome.filled, reason: outcome.reason } : { filled: outcome.filled }
    }
  }
  if (name === 'goto') {
    const result = await controller.open(schemas.goto.parse(args).url, 10_000, false, false, true, signal, target.tabId)
    return {
      observation: result.tabId !== target.tabId,
      value: {
        ...result,
        ...(result.tabId !== target.tabId
          ? {
              handleInvalidated: true,
              message:
                'Navigation completed in a replacement guest. Call browser.getTab({ tabId: result.tabId }) before continuing; the previous tab handle is no longer valid.'
            }
          : {})
      }
    }
  }
  if (name === 'getScreenshot') {
    const { images, ...metadata } = await controller.screenshot(
      schemas.getScreenshot.parse(args),
      false,
      target.tabId,
      options.signal
    )
    return {
      observation: true,
      value: {
        ...metadata,
        id: randomUUID(),
        tabId: target.tabId,
        images: images.map(({ region, scale, index }) => ({ region, scale, index }))
      },
      images
    }
  }
  return session.run(async () => {
    const metadata = () => ({
      tabId: target.tabId,
      url: sanitizeSnapshotUrl(session.guest.getURL()),
      title: session.guest.getTitle(),
      securityLevel: getWebContentsSecurityState(session.guest).level,
      ...(session.pendingDialog ? { dialog: session.pendingDialog } : {}),
      ...session.takeEvents(),
      ...controller.takeHostEvents?.(target.tabId)
    })
    if (name === 'getTab' || name === 'getAXState') {
      try {
        const state = await session.snapshot({ ...schemas.getAXState.parse(args), full: true }, options)
        return {
          observation: true,
          value: { ...metadata(), id: randomUUID(), text: state.text, complete: !state.snapshot.truncated }
        }
      } catch (error) {
        if (name !== 'getTab' || !(error instanceof BrowserSessionError) || error.code !== 'dialog_open') throw error
        options.signal.throwIfAborted()
        return {
          observation: true,
          value: {
            ...metadata(),
            id: randomUUID(),
            dialog: error.dialog,
            complete: false,
            text: 'Initial observation blocked by a dialog. Use tab.handleDialog(), then tab.getAXState().'
          }
        }
      }
    }
    if (name === 'find') return { value: { ...metadata(), ...(await session.find(schemas.find.parse(args), options)) } }
    if (name === 'listWebTools') return { value: { ...metadata(), ...(await session.webTools.list(options)) } }
    if (name === 'callWebTool') {
      const input = schemas.callWebTool.parse(args)
      const result = await session.webTools.call(input.toolId, input.args, options)
      return { value: { ...metadata(), ...result } }
    }
    if (name === 'getConsoleMessages') {
      const input = schemas.getConsoleMessages.parse(args)
      return { value: { ...metadata(), ...(await session.readConsoleMessages(input.level, input.clear, options)) } }
    }
    if (name === 'getNetworkRequests') {
      await session.send('Network.enable', undefined, options)
      return { value: { ...metadata(), ...session.networkRequests(schemas.getNetworkRequests.parse(args).clear) } }
    }
    if (name === 'waitFor') {
      const input = schemas.waitFor.parse(args)
      options.deadline = Date.now() + input.timeoutMs
      while (true) {
        options.signal.throwIfAborted()
        if (Date.now() >= options.deadline) throw new BrowserSessionError('timeout')
        if (input.ref && !input.gone) session.resolveRef(input.ref)
        const state = await session.snapshot({ full: true }, options)
        const checks: boolean[] = []
        if (input.text !== undefined) checks.push(state.snapshot.nodes.some((node) => node.name.includes(input.text!)))
        if (input.ref !== undefined) checks.push(state.snapshot.nodes.some((node) => node.ref === input.ref))
        if (checks.every((present) => (input.gone ? !present : present)))
          return {
            observation: true,
            value: { ...metadata(), id: randomUUID(), text: state.text, complete: !state.snapshot.truncated }
          }
        await session.pause(250, options)
      }
    }
    const { value, navigated } = await settleAction(
      session,
      async () => {
        switch (name) {
          case 'click': {
            const p = schemas.click.parse(args)
            return click(session, p.ref, p.button, p.count, options)
          }
          case 'hover':
            return hover(session, schemas.hover.parse(args).ref, options)
          case 'type': {
            const p = schemas.type.parse(args)
            return typeText(session, p.ref, p.text, p.clear, p.submit, options)
          }
          case 'pressKey':
            return pressKey(session, schemas.pressKey.parse(args).key, options)
          case 'scroll': {
            const p = schemas.scroll.parse(args)
            return scroll(session, p.ref, p.pages, options)
          }
          case 'selectOption': {
            const p = schemas.selectOption.parse(args)
            return selectOption(session, p.ref, p.values, options)
          }
          case 'handleDialog':
            if (!session.pendingDialog) throw new BrowserSessionError('not_found')
            return session.send('Page.handleJavaScriptDialog', schemas.handleDialog.parse(args), options)
          case 'goBack':
          case 'goForward': {
            const history = await session.send('Page.getNavigationHistory', undefined, options)
            const entry = history.entries[history.currentIndex + (name === 'goBack' ? -1 : 1)]
            if (!entry) throw new BrowserSessionError('not_found')
            if (entry.url !== 'about:blank') controller.validateUrl(entry.url)
            return session.send('Page.navigateToHistoryEntry', { entryId: entry.id }, options)
          }
        }
      },
      options
    )
    return { value: { ...metadata(), ...value, navigated, status: 'completed' } }
  }, options)
}
