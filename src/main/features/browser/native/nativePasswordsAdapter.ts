import type {
  NativeAutofillSuggestionRequest,
  NativeFillCredentialResult,
  NativePasswordSavePrompt,
  NativeSessionPasswords
} from './browserApiContract'

type ForkSessionWithPasswords = Electron.Session & {
  passwords?: NativeSessionPasswords
}

type ForkWebContentsWithPasswords = Electron.WebContents & {
  fillSavedCredential?: (options: {
    credentialId: string
    frameId?: number | [number, number]
    submit?: boolean
  }) => Promise<NativeFillCredentialResult>
  on(
    event: 'password-save-prompt',
    listener: (event: Electron.Event, prompt: NativePasswordSavePrompt) => void
  ): unknown
  removeListener(
    event: 'password-save-prompt',
    listener: (event: Electron.Event, prompt: NativePasswordSavePrompt) => void
  ): unknown
  on(
    event: 'autofill-suggestions',
    listener: (event: Electron.Event, request: NativeAutofillSuggestionRequest) => void
  ): unknown
  removeListener(
    event: 'autofill-suggestions',
    listener: (event: Electron.Event, request: NativeAutofillSuggestionRequest) => void
  ): unknown
}

export function getNativeSessionPasswords(ses: Electron.Session): NativeSessionPasswords | undefined {
  const passwords = (ses as ForkSessionWithPasswords).passwords
  if (!passwords || typeof passwords.enable !== 'function') return undefined
  return passwords
}

export function enableNativePasswords(ses: Electron.Session): NativeSessionPasswords | undefined {
  const passwords = getNativeSessionPasswords(ses)
  if (!passwords) return undefined
  passwords.enable()
  return passwords
}

export async function fillWebContentsSavedCredential(
  wc: Electron.WebContents,
  options: { credentialId: string; frameId?: number | [number, number]; submit?: boolean }
): Promise<NativeFillCredentialResult> {
  if (wc.isDestroyed()) return { filled: false, reason: 'no_login_form' }
  const forkWc = wc as ForkWebContentsWithPasswords
  if (typeof forkWc.fillSavedCredential !== 'function') {
    return { filled: false, reason: 'not_found' }
  }
  return forkWc.fillSavedCredential(options)
}

export function subscribeWebContentsPasswordSavePrompt(
  wc: Electron.WebContents,
  listener: (prompt: NativePasswordSavePrompt) => void
): () => void {
  if (wc.isDestroyed()) return () => {}
  const forkWc = wc as ForkWebContentsWithPasswords
  const handler = (_event: Electron.Event, prompt: NativePasswordSavePrompt) => listener(prompt)
  forkWc.on('password-save-prompt', handler)
  return () => {
    if (!wc.isDestroyed()) {
      forkWc.removeListener('password-save-prompt', handler)
    }
  }
}

export function subscribeWebContentsAutofillSuggestions(
  wc: Electron.WebContents,
  listener: (request: NativeAutofillSuggestionRequest) => void
): () => void {
  if (wc.isDestroyed()) return () => {}
  const forkWc = wc as ForkWebContentsWithPasswords
  const handler = (_event: Electron.Event, request: NativeAutofillSuggestionRequest) => listener(request)
  forkWc.on('autofill-suggestions', handler)
  return () => {
    if (!wc.isDestroyed()) {
      forkWc.removeListener('autofill-suggestions', handler)
    }
  }
}
