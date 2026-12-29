import { Text, View, effect, host, mount, signal } from 'nsh'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  Checkbox,
  Input,
  Separator,
  Spinner
} from 'nsh-shadcn'
import { FileDialog, currentWindow } from 'nsh/desktop'

import { BrandAccentBar, CherryBrandHeader, CherryProgressBar, type BrandAccent } from './brand'
import { getCopy, type Locale, type OperationKind, type ProgressPhaseKey } from './i18n'

type ScreenMode = 'setup' | 'progress' | 'uninstall'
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

  const locale = signal<Locale>(initial.locale ?? 'zh')
  const mode = signal<ScreenMode>(initial.mode ?? 'setup')
  const operation = signal<OperationKind>(initial.operation ?? 'install')

  // Setup Wizard state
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
  const progressPct = signal<number>(6)
  const detailText = signal<string>('')
  const errorMessage = signal<string>('')
  const isDone = signal<boolean>(false)
  const isError = signal<boolean>(false)
  const blockingProcesses = signal<BlockingProcess[]>([])
  let autoCloseTimer: ReturnType<typeof setTimeout> | null = null

  const copy = () => getCopy(locale())
  const isBusy = () => mode() === 'progress' && !isDone() && !isError()

  const accent = (): BrandAccent => {
    if (mode() === 'progress' && isError()) return 'error'
    if (mode() === 'progress' && isDone()) return 'success'
    return 'cherry'
  }

  const closeWindow = () => {
    if (autoCloseTimer !== null) {
      clearTimeout(autoCloseTimer)
      autoCloseTimer = null
    }
    try {
      currentWindow()?.close()
    } catch {
      // Headless test environments may not expose a native window handle.
    }
  }

  const toggleLocale = () => {
    locale.set(locale() === 'zh' ? 'en' : 'zh')
  }

  // Center the window once mounted and keep title + close lock synchronized with state.
  let centeredOnce = false
  effect(() => {
    const win = currentWindow()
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
        ? c.setupTitle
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
      // Never fill progress bar to 100% on error; keep last valid percentage.
      errorMessage.set(evt.detail ? `${evt.message}\n${evt.detail}` : evt.message)
      return
    }
    if (typeof evt.fraction === 'number' && Number.isFinite(evt.fraction)) {
      const clamped = Math.max(0, Math.min(100, Math.round(evt.fraction * 100)))
      progressPct.set(clamped)
    }
    if (evt.detail) {
      detailText.set(evt.detail)
    }
    if (evt.isDone || evt.phase === 'completed') {
      progressPct.set(100)
      isDone.set(true)
      isError.set(false)
      blockingProcesses.set([])
      if (autoCloseTimer === null) {
        autoCloseTimer = setTimeout(() => {
          closeWindow()
        }, 1200)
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
      // Fallback: ask host to open folder picker if platform dialog is unavailable.
      try {
        const res = await host.call<{ path?: string }>('browseDir', {
          current: installDir()
        })
        if (res?.path) {
          installDir.set(res.path)
          customDirEdited.set(true)
        }
      } catch {
        // User cancelled or dialog unavailable.
      }
    }
  }

  const handleStartInstall = () => {
    const dir = installDir().trim()
    if (!dir) return
    operation.set('install')
    phase.set('preparing')
    progressPct.set(5)
    detailText.set(dir)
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
    progressPct.set(12)
    detailText.set(installDir())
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
    closeWindow()
  }

  const handleLockAction = (action: 'retry' | 'force_close' | 'cancel') => {
    blockingProcesses.set([])
    host.post('lockAction', { action })
  }

  return (
    <View class="flex-1 bg-background text-foreground">
      <BrandAccentBar accent={accent} />

      <View class="flex-1 p-6 justify-between gap-5">
        {/* SETUP WIZARD */}
        {mode() === 'setup' ? (
          <View class="flex-1 justify-between gap-4">
            <CherryBrandHeader
              title={() => copy().setupTitle}
              subtitle={() => copy().setupSubtitle}
              version={initial.version}
              copy={copy}
              onToggleLocale={toggleLocale}
            />

            <Card class="bg-card border border-border rounded-xl py-0">
              <CardContent class="p-4 gap-3.5">
                {/* Install Location */}
                <View class="gap-2">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-xs font-semibold text-foreground">{copy().installLocation}</Text>
                    <Badge
                      label={scope() === 'per_user' ? copy().scopePerUserBadge : copy().scopePerMachineBadge}
                      variant="outline"
                    />
                  </View>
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

                <Separator />

                {/* Install Scope */}
                <View class="gap-2">
                  <Text class="text-xs font-semibold text-foreground">{copy().installScope}</Text>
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
                </View>

                <Separator />

                {/* Options */}
                <View class="gap-2.5">
                  <Text class="text-xs font-semibold text-foreground">{copy().optionsLabel}</Text>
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
              </CardContent>
            </Card>

            {/* Footer */}
            <View class="flex-row items-center justify-between pt-1">
              <Text class="text-xs text-muted-foreground">{copy().brandFooter}</Text>
              <View class="flex-row items-center gap-2.5">
                <Button label={copy().cancel} variant="outline" onPress={handleCancel} />
                <Button
                  label={copy().installNow}
                  icon="download"
                  disabled={installDir().trim().length === 0}
                  onPress={handleStartInstall}
                />
              </View>
            </View>
          </View>
        ) : null}

        {/* PROGRESS SCREEN (Install / Update / Migrate / Uninstall) */}
        {mode() === 'progress' ? (
          <View class="flex-1 justify-between gap-4">
            <CherryBrandHeader
              title={() =>
                isError()
                  ? copy().progressFailTitle[operation()]
                  : isDone()
                    ? copy().progressDoneTitle[operation()]
                    : copy().progressTitle[operation()]
              }
              subtitle={() => copy().brandTagline}
              version={initial.version}
              copy={copy}
              onToggleLocale={toggleLocale}
            />

            <Card class="bg-card border border-border rounded-xl py-0">
              <CardContent class="p-5 gap-4">
                <View class="flex-row items-center justify-between gap-3">
                  <View class="flex-row items-center gap-2.5 flex-1">
                    {!isDone() && !isError() ? <Spinner class="size-4 text-[#EA5E5D]" /> : null}
                    <Text class="text-sm font-medium text-foreground">
                      {copy().phaseLabels[phase()] ?? copy().phaseLabels.preparing}
                    </Text>
                  </View>
                  {!isError() ? (
                    <Badge
                      label={`${progressPct()}%`}
                      variant={isDone() ? 'default' : 'secondary'}
                      class={
                        isDone()
                          ? 'bg-[#16A34A] text-white'
                          : 'bg-[#EA5E5D]/12 text-[#D94847] border border-[#EA5E5D]/20'
                      }
                    />
                  ) : null}
                </View>

                <CherryProgressBar percent={progressPct} accent={accent} />

                {/* Cherry Brand 3-step pipeline indicator */}
                {operation() !== 'uninstall' ? (
                  <View class="flex-row items-center gap-2 pt-0.5">
                    {(
                      [
                        {
                          key: 'verify',
                          label: locale() === 'zh' ? '1. 签名校验' : '1. Verify',
                          active: phase() === 'preparing' || phase() === 'downloading' || phase() === 'verifying',
                          passed:
                            phase() === 'staging' ||
                            phase() === 'waitingForExit' ||
                            phase() === 'activating' ||
                            phase() === 'registeringShell' ||
                            isDone()
                        },
                        {
                          key: 'stage',
                          label: locale() === 'zh' ? '2. 增量写入' : '2. Stage',
                          active: phase() === 'staging' || phase() === 'waitingForExit' || phase() === 'activating',
                          passed: phase() === 'registeringShell' || isDone()
                        },
                        {
                          key: 'shell',
                          label: locale() === 'zh' ? '3. 系统集成' : '3. Integrate',
                          active: phase() === 'registeringShell',
                          passed: isDone()
                        }
                      ] as const
                    ).map((step) => (
                      <Badge
                        key={step.key}
                        label={step.label}
                        variant={step.passed || step.active ? 'secondary' : 'outline'}
                        icon={step.passed ? 'check' : undefined}
                        class={
                          step.passed
                            ? 'bg-[#16A34A]/12 text-[#15803D] border border-[#16A34A]/25'
                            : step.active
                              ? 'bg-[#EA5E5D]/12 text-[#D94847] border border-[#EA5E5D]/25'
                              : 'text-muted-foreground'
                        }
                      />
                    ))}
                  </View>
                ) : null}

                {detailText().length > 0 && !isError() ? (
                  <Text class="text-xs text-muted-foreground">{detailText()}</Text>
                ) : null}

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
              </CardContent>
            </Card>

            {/* Footer */}
            <View class="flex-row items-center justify-between pt-1">
              <Text class="text-xs text-muted-foreground">
                {isError() ? copy().brandFooter : isDone() ? copy().autoCloseHint : copy().workingHint}
              </Text>
              <View class="flex-row items-center gap-2">
                {isDone() ? <Button label={copy().done} icon="check" onPress={closeWindow} /> : null}
                {isError() ? <Button label={copy().close} variant="outline" icon="x" onPress={closeWindow} /> : null}
              </View>
            </View>
          </View>
        ) : null}

        {/* UNINSTALL CONFIRMATION */}
        {mode() === 'uninstall' ? (
          <View class="flex-1 justify-between gap-4">
            <CherryBrandHeader
              title={() => copy().uninstallTitle}
              subtitle={() => copy().uninstallSubtitle}
              version={initial.version}
              copy={copy}
              onToggleLocale={toggleLocale}
            />

            <Card class="bg-card border border-border rounded-xl py-0">
              <CardContent class="p-4 gap-3.5">
                <View class="gap-1.5">
                  <Text class="text-xs font-semibold text-foreground">{copy().uninstallLocationLabel}</Text>
                  <View class="px-3 py-2 rounded-md bg-muted border border-border">
                    <Text class="text-xs text-muted-foreground">{installDir()}</Text>
                  </View>
                </View>

                <Separator />

                <View class="gap-2">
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
              </CardContent>
            </Card>

            {/* Footer */}
            <View class="flex-row items-center justify-between pt-1">
              <Text class="text-xs text-muted-foreground">{copy().brandFooter}</Text>
              <View class="flex-row items-center gap-2.5">
                <Button label={copy().cancel} variant="outline" onPress={handleCancel} />
                <Button
                  label={copy().confirmUninstall}
                  variant="destructive"
                  icon="trash-2"
                  onPress={handleConfirmUninstall}
                />
              </View>
            </View>
          </View>
        ) : null}
      </View>
    </View>
  )
}

mount(App)
