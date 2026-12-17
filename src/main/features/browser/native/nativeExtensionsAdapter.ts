import type {
  NativeExtensionActionState,
  NativeExtensionBrowserDelegate,
  NativeExtensionPermissions,
  NativeExtensionTabMeta
} from './browserApiContract'

type ForkExtensions = Electron.Extensions & {
  installCrx?: (crxPath: string) => Promise<Electron.Extension>
  setExtensionEnabled?: (extensionId: string, enabled: boolean) => Promise<void>
  isExtensionEnabled?: (extensionId: string) => boolean
  getPermissions?: (extensionId: string) => NativeExtensionPermissions | null
  setBrowserDelegate?: (delegate: NativeExtensionBrowserDelegate | null) => void
  registerTab?: (wc: Electron.WebContents, meta?: NativeExtensionTabMeta) => void
  unregisterTab?: (wc: Electron.WebContents) => void
  getActionState?: (extensionId: string, tabId?: number) => NativeExtensionActionState | null
  triggerAction?: (extensionId: string, tabId: number) => Promise<{ popupUrl?: string }>
}

function getForkExtensions(ses: Electron.Session): ForkExtensions | undefined {
  return ses.extensions
}

export function isNativeExtensionsPhase3Supported(ses: Electron.Session): boolean {
  const ext = getForkExtensions(ses)
  return Boolean(
    ext &&
    typeof ext.setBrowserDelegate === 'function' &&
    typeof ext.isExtensionEnabled === 'function' &&
    typeof ext.getPermissions === 'function' &&
    typeof ext.registerTab === 'function' &&
    typeof ext.unregisterTab === 'function' &&
    typeof ext.setExtensionEnabled === 'function' &&
    typeof ext.getActionState === 'function' &&
    typeof ext.triggerAction === 'function' &&
    typeof ext.installCrx === 'function'
  )
}

export function installNativeExtensionDelegate(
  ses: Electron.Session,
  delegate: NativeExtensionBrowserDelegate
): () => void {
  const ext = getForkExtensions(ses)
  if (!ext || typeof ext.setBrowserDelegate !== 'function') {
    return () => {}
  }
  ext.setBrowserDelegate(delegate)
  return () => {
    ext.setBrowserDelegate?.(null)
  }
}

export function registerExtensionTab(
  ses: Electron.Session,
  wc: Electron.WebContents,
  meta?: NativeExtensionTabMeta
): void {
  if (wc.isDestroyed()) return
  getForkExtensions(ses)?.registerTab?.(wc, meta)
}

export function unregisterExtensionTab(ses: Electron.Session, wc: Electron.WebContents): void {
  if (wc.isDestroyed()) return
  getForkExtensions(ses)?.unregisterTab?.(wc)
}

export async function loadUnpackedExtension(
  ses: Electron.Session,
  dirPath: string
): Promise<Electron.Extension | null> {
  const ext = getForkExtensions(ses)
  if (!ext || typeof ext.loadExtension !== 'function') return null
  return ext.loadExtension(dirPath, { allowFileAccess: false })
}

export async function installCrxExtension(ses: Electron.Session, crxPath: string): Promise<Electron.Extension | null> {
  const ext = getForkExtensions(ses)
  if (!ext || typeof ext.installCrx !== 'function') return null
  return ext.installCrx(crxPath)
}

export function removeNativeExtension(ses: Electron.Session, extensionId: string): void {
  getForkExtensions(ses)?.removeExtension(extensionId)
}

export async function setNativeExtensionEnabled(
  ses: Electron.Session,
  extensionId: string,
  enabled: boolean
): Promise<boolean> {
  const ext = getForkExtensions(ses)
  if (!ext || typeof ext.setExtensionEnabled !== 'function') return false
  await ext.setExtensionEnabled(extensionId, enabled)
  return true
}

export function isNativeExtensionEnabled(ses: Electron.Session, extensionId: string): boolean {
  const ext = getForkExtensions(ses)
  if (ext && typeof ext.isExtensionEnabled === 'function') {
    return ext.isExtensionEnabled(extensionId)
  }
  return Boolean(ext?.getExtension(extensionId))
}

export function getNativeExtensionPermissions(ses: Electron.Session, extensionId: string): NativeExtensionPermissions {
  const ext = getForkExtensions(ses)
  if (ext && typeof ext.getPermissions === 'function') {
    return ext.getPermissions(extensionId) ?? { apis: [], hosts: [] }
  }
  return { apis: [], hosts: [] }
}

export function getNativeExtensionActionState(
  ses: Electron.Session,
  extension: Electron.Extension,
  tabId?: number
): NativeExtensionActionState {
  const ext = getForkExtensions(ses)
  if (ext && typeof ext.getActionState === 'function') {
    const nativeState = ext.getActionState(extension.id, tabId)
    if (nativeState) return nativeState
  }
  return {
    title: extension.name,
    badgeText: '',
    badgeBgColor: '',
    badgeTextColor: '',
    enabled: isNativeExtensionEnabled(ses, extension.id)
  }
}

export async function triggerNativeExtensionAction(
  ses: Electron.Session,
  extensionId: string,
  tabId: number
): Promise<{ popupUrl?: string }> {
  const ext = getForkExtensions(ses)
  if (!ext || typeof ext.triggerAction !== 'function') return {}
  return ext.triggerAction(extensionId, tabId)
}
