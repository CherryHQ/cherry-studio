import type { BrowserSecurityState } from '@shared/ipc/schemas/browser'

import type {
  NativeNavigationSafetyDecision,
  NativeNavigationSafetyDetails,
  NativeSecurityState
} from './browserApiContract'

type ForkWebContents = Electron.WebContents & {
  getSecurityState?: () => NativeSecurityState
  showCertificateViewer?: () => boolean
  on(event: 'security-state-changed', listener: (event: Electron.Event, state: NativeSecurityState) => void): unknown
  removeListener(
    event: 'security-state-changed',
    listener: (event: Electron.Event, state: NativeSecurityState) => void
  ): unknown
}

type ForkSession = Electron.Session & {
  setNavigationSafetyHandler?: (
    handler:
      | ((
          details: NativeNavigationSafetyDetails
        ) => Promise<NativeNavigationSafetyDecision> | NativeNavigationSafetyDecision)
      | null
  ) => void
}

const EMPTY_SECURITY_STATE: NativeSecurityState = {
  level: 'none',
  schemeIsCryptographic: false,
  certStatus: [],
  displayedMixedContent: false,
  ranMixedContent: false,
  maliciousContentStatus: 'none'
}

function fallbackSecurityStateFromUrl(rawUrl: string): NativeSecurityState {
  if (!rawUrl) return { ...EMPTY_SECURITY_STATE }
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'https:') {
      return {
        ...EMPTY_SECURITY_STATE,
        level: 'secure',
        schemeIsCryptographic: true
      }
    }
    if (parsed.protocol === 'http:') {
      return {
        ...EMPTY_SECURITY_STATE,
        level: 'warning',
        schemeIsCryptographic: false
      }
    }
  } catch {
    return { ...EMPTY_SECURITY_STATE }
  }
  return { ...EMPTY_SECURITY_STATE }
}

export function getWebContentsSecurityState(wc: Electron.WebContents): NativeSecurityState {
  if (wc.isDestroyed()) return { ...EMPTY_SECURITY_STATE }
  const forkWc = wc as ForkWebContents
  if (typeof forkWc.getSecurityState === 'function') {
    return forkWc.getSecurityState()
  }
  return fallbackSecurityStateFromUrl(wc.getURL())
}

export function showWebContentsCertificateViewer(wc: Electron.WebContents): boolean {
  if (wc.isDestroyed()) return false
  const forkWc = wc as ForkWebContents
  if (typeof forkWc.showCertificateViewer === 'function') {
    return Boolean(forkWc.showCertificateViewer())
  }
  return false
}

export function toBrowserSecurityStateDto(state: NativeSecurityState): BrowserSecurityState {
  const cert = state.certificate
  return {
    level: state.level,
    schemeIsCryptographic: state.schemeIsCryptographic,
    certStatus: [...state.certStatus],
    displayedMixedContent: state.displayedMixedContent,
    ranMixedContent: state.ranMixedContent,
    maliciousContentStatus: state.maliciousContentStatus,
    ...(cert
      ? {
          certificate: {
            subjectName: cert.subjectName,
            issuerName: cert.issuerName,
            validStart: cert.validStart,
            validExpiry: cert.validExpiry,
            fingerprint: cert.fingerprint
          }
        }
      : {})
  }
}

export function subscribeWebContentsSecurityState(
  wc: Electron.WebContents,
  listener: (state: NativeSecurityState) => void
): () => void {
  const forkWc = wc as ForkWebContents
  const hasNativeGet = typeof forkWc.getSecurityState === 'function'
  const onNative = (_event: Electron.Event, state: NativeSecurityState) => listener(state)
  const onNavigate = () => listener(getWebContentsSecurityState(wc))

  if (hasNativeGet) {
    forkWc.on('security-state-changed', onNative)
    return () => {
      if (!wc.isDestroyed()) forkWc.removeListener('security-state-changed', onNative)
    }
  }

  wc.on('did-navigate', onNavigate)
  wc.on('did-navigate-in-page', onNavigate)
  return () => {
    if (!wc.isDestroyed()) {
      wc.removeListener('did-navigate', onNavigate)
      wc.removeListener('did-navigate-in-page', onNavigate)
    }
  }
}

export function installNavigationSafetyHandler(
  ses: Electron.Session,
  handler: (
    details: NativeNavigationSafetyDetails
  ) => Promise<NativeNavigationSafetyDecision> | NativeNavigationSafetyDecision
): () => void {
  const forkSession = ses as ForkSession
  if (typeof forkSession.setNavigationSafetyHandler !== 'function') {
    return () => {}
  }
  forkSession.setNavigationSafetyHandler(handler)
  return () => {
    forkSession.setNavigationSafetyHandler?.(null)
  }
}
