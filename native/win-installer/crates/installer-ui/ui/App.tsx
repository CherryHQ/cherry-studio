import { Text, View, effect, host, mount, signal } from 'nsh'
import { Alert, AlertDescription, AlertTitle, Button, Checkbox, Input, Separator, Spinner } from 'nsh-shadcn'
import { FileDialog, currentWindow } from 'nsh/desktop'

import { CherryBrandMark, CherryProgressBar, type ProgressTone } from './brand'
import { getCopy, type Locale, type OperationKind, type ProgressPhaseKey } from './i18n'

type ScreenMode = 'setup' | 'custom' | 'progress' | 'uninstall'
type InstallScope = 'per_user' | 'per_machine'

interface BlockingProcess {
  pid: number
  name: string
}

interface ProgressPayload {
  phase: ProgressPhaseKey
  fraction: number | null
  message: string
  detail: string | null
  isDone?: boolean
  isError?: boolean
  blockingProcesses?: BlockingProcess[]
}

interface InitialParams {
  mode?: ScreenMode
  operation?: OperationKind
  locale?: Locale
  version?: string
  installDir?: string
  defaultPerUserDir?: string
  defaultPerMachineDir?: string
  scope?: InstallScope
  createDesktopShortcut?: boolean
  createStartMenuShortcut?: boolean
  launchAfterInstall?: boolean
}

function readParams(): InitialParams {
  const raw = (host.params ?? {}) as Record<string, unknown>
  return {
    mode: (raw.mode as ScreenMode) ?? 'setup',
    operation: (raw.operation as OperationKind) ?? 'install',
    locale: raw.locale === 'en' ? 'en' : 'zh',
    version: typeof raw.version === 'string' && raw.version.length > 0 ? raw.version : undefined,
    installDir: typeof raw.installDir === 'string' ? raw.installDir : '',
    defaultPerUserDir: typeof raw.defaultPerUserDir === 'string' ? raw.defaultPerUserDir : '',
    defaultPerMachineDir: typeof raw.defaultPerMachineDir === 'string' ? raw.defaultPerMachineDir : '',
    scope: raw.scope === 'per_machine' ? 'per_machine' : 'per_user',
    createDesktopShortcut: typeof raw.createDesktopShortcut === 'boolean' ? raw.createDesktopShortcut : true,
    createStartMenuShortcut: typeof raw.createStartMenuShortcut === 'boolean' ? raw.createStartMenuShortcut : true,
    launchAfterInstall: typeof raw.launchAfterInstall === 'boolean' ? raw.launchAfterInstall : true
  }
}

function App() {
  const initial = readParams()
  // Capture the main window handle during render so event handlers and timers can reach it.
  const mainWin = currentWindow()

  const locale = signal<Locale>(initial.locale ?? 'zh')
  const mode = signal<ScreenMode>(initial.mode ?? 'setup')
  const operation = signal<OperationKind>(initial.operation ?? 'install')

  // Setup & Custom Install state
  const scope = signal<InstallScope>(initial.scope ?? 'per_user')
  const installDir = signal<string>(initial.installDir ?? '')
  const customDirEdited = signal<boolean>(false)
  const createDesktop = signal<boolean>(initial.createDesktopShortcut ?? true)
  const createStartMenu = signal<boolean>(initial.createStartMenuShortcut ?? true)
  const launchAfter = signal<boolean>(initial.launchAfterInstall ?? true)

  // Uninstall state — unchecked by default so user data is safely preserved
  const removeUserData = signal<boolean>(false)

  // Progress state
  const phase = signal<ProgressPhaseKey>('preparing')
  const progressPct = signal<number>(8)
  const errorMessage = signal<string>('')
  const isDone = signal<boolean>(false)
  const isError = signal<boolean>(false)
  const blockingProcesses = signal<BlockingProcess[]>([])
  let autoCloseTimer: ReturnType<typeof setTimeout> | null = null

  const copy = () => getCopy(locale())
  const isBusy = () => mode() === 'progress' && !isDone() && !isError()
  const progressTone = (): ProgressTone => (isError() ? 'error' : 'cherry')

  const requestClose = (ok: boolean) => {
    if (autoCloseTimer !== null) {
      clearTimeout(autoCloseTimer)
      autoCloseTimer = null
    }
    // Notify Rust host first so Win32 WM_CLOSE + clean process teardown ALWAYS executes.
    host.post('close', { ok })
    try {
      const win = mainWin ?? currentWindow()
      win?.set({ closeOnPress: true })
      win?.close()
    } catch {
      // Headless test engines may not expose a native window handle.
    }
  }

  const toggleLocale = () => {
    locale.set(locale() === 'zh' ? 'en' : 'zh')
  }

  // Center the window once mounted and synchronize window title + close protection.
  let centeredOnce = false
  effect(() => {
    const win = mainWin ?? currentWindow()
    if (!win) return
    if (!centeredOnce) {
      centeredOnce = true
      try {
        win.center()
      } catch {
        // Ignore on headless engines.
      }
    }
    const c = copy()
    const m = mode()
    const op = operation()
    const title =
      m === 'setup'
        ? c.welcomeTitle
        : m === 'custom'
          ? c.customTitle
          : m === 'uninstall'
            ? c.uninstallTitle
            : isError()
              ? c.progressFailTitle[op]
              : isDone()
                ? c.progressDoneTitle[op]
                : c.progressTitle[op]
    try {
      win.set({
        title,
        closeOnPress: !isBusy()
      })
    } catch {
      // Ignore on headless engines.
    }
  })

  // Subscribe to host progress events (HostChannel buffers early events before mount).
  host.on<ProgressPayload>('progress', (evt) => {
    if (!evt) return
    if (evt.phase) {
      phase.set(evt.phase)
    }
    if (Array.isArray(evt.blockingProcesses)) {
      blockingProcesses.set(evt.blockingProcesses)
    }
    if (evt.isError || evt.phase === 'failed') {
      isError.set(true)
      isDone.set(false)
      // Never fill progress bar to 100% on failure; preserve last valid percentage.
      errorMessage.set(evt.detail ? `${evt.message}\n${evt.detail}` : evt.message)
      return
    }
    if (typeof evt.fraction === 'number' && Number.isFinite(evt.fraction)) {
      const clamped = Math.max(0, Math.min(100, Math.round(evt.fraction * 100)))
      progressPct.set(clamped)
    }
    if (evt.isDone || evt.phase === 'completed') {
      progressPct.set(100)
      isDone.set(true)
      isError.set(false)
      blockingProcesses.set([])
      if (autoCloseTimer === null) {
        autoCloseTimer = setTimeout(() => {
          requestClose(true)
        }, 900)
      }
    }
  })

  const handleScopeChange = (next: InstallScope) => {
    scope.set(next)
    if (!customDirEdited()) {
      const target = next === 'per_machine' ? initial.defaultPerMachineDir : initial.defaultPerUserDir
      if (target) {
        installDir.set(target)
      }
    }
  }

  const handleBrowseFolder = async () => {
    try {
      const picked = await FileDialog.openFolder({
        title: copy().installLocation,
        directory: installDir() || undefined
      })
      if (picked && picked.path) {
        installDir.set(picked.path)
        customDirEdited.set(true)
      }
    } catch {
      try {
        const res = await host.call<{ path?: string }>('browseDir', {
          current: installDir()
        })
        if (res?.path) {
          installDir.set(res.path)
          customDirEdited.set(true)
        }
      } catch {
        // Cancelled or dialog unavailable.
      }
    }
  }

  const handleStartInstall = () => {
    const dir = installDir().trim()
    if (!dir) return
    operation.set('install')
    phase.set('preparing')
    progressPct.set(6)
    isDone.set(false)
    isError.set(false)
    errorMessage.set('')
    mode.set('progress')
    host.post('startInstall', {
      installDir: dir,
      scope: scope(),
      createDesktopShortcut: createDesktop(),
      createStartMenuShortcut: createStartMenu(),
      launchAfterInstall: launchAfter()
    })
  }

  const handleConfirmUninstall = () => {
    operation.set('uninstall')
    phase.set('preparing')
    progressPct.set(15)
    isDone.set(false)
    isError.set(false)
    errorMessage.set('')
    mode.set('progress')
    host.post('confirmUninstall', {
      confirmed: true,
      removeUserData: removeUserData()
    })
  }

  const handleCancel = () => {
    host.post('cancel', {})
    requestClose(false)
  }

  const handleLockAction = (action: 'retry' | 'force_close' | 'cancel') => {
    blockingProcesses.set([])
    host.post('lockAction', { action })
  }

  const welcomeFootnote = () => {
    const ver = initial.version ? `v${initial.version} · ` : ''
    return `${ver}${copy().defaultTargetHint}`
  }

  return (
    <View class="flex-1 bg-background text-foreground">
      {/* 1. WELCOME / ONE-CLICK INSTALL (Default hero matching Cherry Studio's welcome screen) */}
      {mode() === 'setup' ? (
        <View class="flex-1 px-7 py-5 justify-between">
          <View class="flex-row items-center justify-end">
            <Button label={copy().langToggle} variant="ghost" size="sm" icon="globe" onPress={toggleLocale} />
          </View>

          <View class="flex-1 items-center justify-center gap-6">
            <View class="items-center gap-3.5">
              <CherryBrandMark size="lg" />
              <View class="items-center gap-1.5">
                <Text class="text-2xl font-bold tracking-tight text-foreground">{copy().welcomeTitle}</Text>
                <Text class="text-sm text-muted-foreground">{copy().welcomeSubtitle}</Text>
              </View>
            </View>

            <View class="w-72 gap-2.5">
              <Button
                label={copy().oneClickInstall}
                size="lg"
                class="w-full"
                disabled={installDir().trim().length === 0}
                onPress={handleStartInstall}
              />
              <Button
                label={copy().customInstall}
                variant="outline"
                size="lg"
                class="w-full"
                onPress={() => mode.set('custom')}
              />
            </View>
          </View>

          <View class="items-center pb-1">
            <Text class="text-xs text-muted-foreground">{welcomeFootnote()}</Text>
          </View>
        </View>
      ) : null}

      {/* 2. CUSTOM INSTALL ROUTE (Single-layer flat canvas — zero card-in-card) */}
      {mode() === 'custom' ? (
        <View class="flex-1 px-7 py-5 justify-between gap-4">
          <View class="flex-row items-center justify-between">
            <Button
              label={copy().back}
              variant="ghost"
              size="sm"
              icon="chevron-left"
              class="-ml-2.5"
              onPress={() => mode.set('setup')}
            />
            <Button
              label={copy().langToggle}
              variant="ghost"
              size="sm"
              icon="globe"
              class="-mr-2.5"
              onPress={toggleLocale}
            />
          </View>

          <View class="flex-1 gap-4">
            <View class="flex-row items-center gap-3">
              <CherryBrandMark size="sm" />
              <Text class="text-lg font-bold tracking-tight text-foreground">{copy().customTitle}</Text>
            </View>

            {/* Install Location */}
            <View class="gap-1.5">
              <Text class="text-xs font-medium text-muted-foreground">{copy().installLocation}</Text>
              <View class="flex-row items-center gap-2">
                <View class="flex-1">
                  <Input
                    value={installDir()}
                    onChange={(e) => {
                      installDir.set(e.value)
                      customDirEdited.set(true)
                    }}
                  />
                </View>
                <Button label={copy().browse} variant="outline" icon="folder" onPress={handleBrowseFolder} />
              </View>
            </View>

            {/* Install Scope */}
            <View class="gap-1.5">
              <Text class="text-xs font-medium text-muted-foreground">{copy().installScope}</Text>
              <View class="flex-row gap-2">
                <View class="flex-1">
                  <Button
                    label={copy().scopePerUser}
                    variant={scope() === 'per_user' ? 'default' : 'outline'}
                    size="sm"
                    icon="user"
                    class="w-full justify-start"
                    onPress={() => handleScopeChange('per_user')}
                  />
                </View>
                <View class="flex-1">
                  <Button
                    label={copy().scopePerMachine}
                    variant={scope() === 'per_machine' ? 'default' : 'outline'}
                    size="sm"
                    icon="lock"
                    class="w-full justify-start"
                    onPress={() => handleScopeChange('per_machine')}
                  />
                </View>
              </View>
              {scope() === 'per_machine' ? (
                <Text class="text-xs text-muted-foreground">{copy().scopeAdminHint}</Text>
              ) : null}
            </View>

            <Separator />

            {/* Options */}
            <View class="gap-2.5">
              <Text class="text-xs font-medium text-muted-foreground">{copy().optionsLabel}</Text>
              <View class="flex-row items-center gap-2.5">
                <Checkbox
                  checked={createDesktop()}
                  accessibilityLabel={copy().createDesktopShortcut}
                  onCheckedChange={(e) => createDesktop.set(e.checked)}
                />
                <Text class="text-sm text-foreground">{copy().createDesktopShortcut}</Text>
              </View>
              <View class="flex-row items-center gap-2.5">
                <Checkbox
                  checked={createStartMenu()}
                  accessibilityLabel={copy().createStartMenuShortcut}
                  onCheckedChange={(e) => createStartMenu.set(e.checked)}
                />
                <Text class="text-sm text-foreground">{copy().createStartMenuShortcut}</Text>
              </View>
              <View class="flex-row items-center gap-2.5">
                <Checkbox
                  checked={launchAfter()}
                  accessibilityLabel={copy().launchAfterInstall}
                  onCheckedChange={(e) => launchAfter.set(e.checked)}
                />
                <Text class="text-sm text-foreground">{copy().launchAfterInstall}</Text>
              </View>
            </View>
          </View>

          <View class="flex-row items-center justify-end gap-2.5 pt-1">
            <Button label={copy().cancel} variant="outline" onPress={handleCancel} />
            <Button
              label={copy().startInstall}
              icon="download"
              disabled={installDir().trim().length === 0}
              onPress={handleStartInstall}
            />
          </View>
        </View>
      ) : null}

      {/* 3. PROGRESS / COMPLETION / ERROR (Calm, centered, zero jargon, restrained brand tone) */}
      {mode() === 'progress' ? (
        <View class="flex-1 px-8 py-5 justify-between">
          <View class="flex-row items-center justify-end">
            <Button label={copy().langToggle} variant="ghost" size="sm" icon="globe" onPress={toggleLocale} />
          </View>

          <View class="flex-1 items-center justify-center gap-5">
            <CherryBrandMark size="lg" />

            <View class="items-center gap-1.5">
              <Text class="text-xl font-bold tracking-tight text-foreground">
                {isError()
                  ? copy().progressFailTitle[operation()]
                  : isDone()
                    ? copy().progressDoneTitle[operation()]
                    : copy().progressTitle[operation()]}
              </Text>
              {!isError() ? (
                <View class="flex-row items-center gap-2">
                  {!isDone() ? <Spinner class="size-3.5 text-[#EA5E5D]" /> : null}
                  <Text class="text-sm text-muted-foreground">
                    {isDone()
                      ? copy().doneSubtext[operation()]
                      : `${copy().phaseLabels[phase()] ?? copy().phaseLabels.preparing} ${progressPct()}%`}
                  </Text>
                </View>
              ) : null}
            </View>

            <View class="w-full max-w-[360px] gap-4">
              <CherryProgressBar percent={progressPct} tone={progressTone} />

              {isError() ? (
                <Alert variant="destructive" icon="circle-alert">
                  <AlertTitle title={copy().progressFailTitle[operation()]} />
                  <AlertDescription description={errorMessage()} />
                </Alert>
              ) : null}

              {blockingProcesses().length > 0 ? (
                <Alert variant="destructive" icon="triangle-alert">
                  <AlertTitle title={copy().blockingTitle} />
                  <AlertDescription
                    description={`${copy().blockingDesc}\n${blockingProcesses()
                      .map((p) => `• ${p.name} (PID ${p.pid})`)
                      .join('\n')}`}
                  />
                  <View class="flex-row items-center gap-2 pt-2">
                    <Button
                      label={copy().retry}
                      variant="outline"
                      size="sm"
                      icon="refresh-cw"
                      onPress={() => handleLockAction('retry')}
                    />
                    <Button
                      label={copy().forceClose}
                      variant="destructive"
                      size="sm"
                      onPress={() => handleLockAction('force_close')}
                    />
                    <Button
                      label={copy().cancel}
                      variant="ghost"
                      size="sm"
                      onPress={() => handleLockAction('cancel')}
                    />
                  </View>
                </Alert>
              ) : null}
            </View>
          </View>

          <View class="flex-row items-center justify-center min-h-9 pb-1">
            {isDone() ? (
              <Button label={copy().done} variant="outline" size="sm" icon="check" onPress={() => requestClose(true)} />
            ) : null}
            {isError() ? (
              <Button label={copy().close} variant="outline" icon="x" onPress={() => requestClose(false)} />
            ) : null}
          </View>
        </View>
      ) : null}

      {/* 4. UNINSTALL CONFIRMATION (Flat single-layer canvas, unambiguous unchecked option) */}
      {mode() === 'uninstall' ? (
        <View class="flex-1 px-7 py-5 justify-between gap-4">
          <View class="flex-row items-center justify-between">
            <View class="flex-row items-center gap-3">
              <CherryBrandMark size="md" />
              <View class="gap-0.5">
                <Text class="text-lg font-bold tracking-tight text-foreground">{copy().uninstallTitle}</Text>
                <Text class="text-xs text-muted-foreground">{copy().uninstallSubtitle}</Text>
              </View>
            </View>
            <Button label={copy().langToggle} variant="ghost" size="sm" icon="globe" onPress={toggleLocale} />
          </View>

          <View class="flex-1 gap-4 justify-center">
            <View class="gap-1.5">
              <Text class="text-xs font-medium text-muted-foreground">{copy().uninstallLocationLabel}</Text>
              <View class="px-3 py-2 rounded-md bg-muted">
                <Text class="text-xs text-muted-foreground">{installDir()}</Text>
              </View>
            </View>

            <Separator />

            <View class="gap-2.5">
              <View class="flex-row items-center gap-2.5">
                <Checkbox
                  checked={removeUserData()}
                  accessibilityLabel={copy().removeUserDataLabel}
                  onCheckedChange={(e) => removeUserData.set(e.checked)}
                />
                <Text class="text-sm font-medium text-foreground">{copy().removeUserDataLabel}</Text>
              </View>

              {!removeUserData() ? (
                <Text class="text-xs text-muted-foreground pl-7 leading-relaxed">{copy().keepUserDataDesc}</Text>
              ) : (
                <Alert variant="destructive" icon="triangle-alert">
                  <AlertTitle title={copy().removeUserDataWarningTitle} />
                  <AlertDescription description={copy().removeUserDataWarningDesc} />
                </Alert>
              )}
            </View>
          </View>

          <View class="flex-row items-center justify-end gap-2.5 pt-1">
            <Button label={copy().cancel} variant="outline" onPress={handleCancel} />
            <Button
              label={copy().confirmUninstall}
              variant="destructive"
              icon="trash-2"
              onPress={handleConfirmUninstall}
            />
          </View>
        </View>
      ) : null}
    </View>
  )
}

mount(App)
