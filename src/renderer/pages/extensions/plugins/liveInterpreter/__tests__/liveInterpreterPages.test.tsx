import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, cleanup, configure, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactElement, useSyncExternalStore } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSharedCacheSelector, useSharedCacheValue } from '@data/hooks/useCache'
import {
  captionIpc,
  segment,
  snapshot,
  SESSION,
  STARTED_AT,
  stateOf,
  storedPreferences
} from '@renderer/components/interpretation/__tests__/captionFixtures'
import { CherryPluginUiHostProvider } from '@renderer/components/plugins/CherryPluginUiHostProvider'
import { PopupHost } from '@renderer/components/PopupHost'
import i18n from '@renderer/i18n/resolver'
import { attachPluginI18nBridge, uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { VoiceDomainError, voiceService } from '@renderer/services/voice'
import { appLaunchpadPageSlot } from '@renderer/utils/pluginUi'
import {
  type CaptionPlace,
  type CaptionSpeaker,
  LIVE_INTERPRETER_PLUGIN_ID,
  type SpokenTranslationState
} from '@shared/ai/interpretation'
import { interpretationErrorCodes, transcriptErrorCodes } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { FILE_IPC_MAX_SAVE_CHUNK_BYTES } from '@shared/ipc/schemas/file'

import { openAt, openPages } from '../../__tests__/pluginPages'
import { getBuiltinUiPlugins } from '../../builtinUiPlugins'
import type { PlaceChange } from '../useCaptionPlace'

vi.mock(
  '@renderer/ipc',
  async () => (await import('@renderer/components/interpretation/__tests__/captionFixtures')).captionIpc.module
)
vi.unmock('@cherrystudio/ui')
vi.unmock('@data/PreferenceService')
vi.unmock('@data/hooks/usePreference')
// People confirm in the real dialog.
vi.mock('@renderer/services/popup', (importOriginal) => importOriginal())
vi.stubGlobal('api', { preference: storedPreferences.api })
const providers = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const store = {
    list: [] as object[],
    change: (list: object[]) => {
      store.list = list
      for (const listener of listeners) listener()
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    }
  }
  return store
})
vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useMutation: () => ({ trigger: vi.fn() }),
  useQuery: (path: string) => {
    const list = useSyncExternalStore(providers.subscribe, () => providers.list)
    return { data: path === '/providers' ? list : [], refetch: vi.fn() }
  },
  useDataChange: vi.fn(),
  useWriteCache: () => vi.fn(),
  useInvalidateCache: () => vi.fn()
}))
vi.mock('@renderer/hooks/agent/useAgent', () => ({ useAgents: () => ({ agents: [] }) }))
vi.mock('@renderer/hooks/useMcpServer', () => ({ useMcpServers: () => ({ mcpServers: [], addMcpServer: vi.fn() }) }))
vi.mock('@renderer/hooks/useSkillLauncher', () => ({
  SkillLauncherProvider: ({ children }: { children: ReactElement }) => children,
  useSkillLauncher: () => vi.fn()
}))

const { preferenceService } = await import('@data/PreferenceService')

const PAGE = `/app/marketplace/plugins/${LIVE_INTERPRETER_PLUGIN_ID}`
const RECOGNITION = `${PAGE}/recognition`
const SOUND = `${PAGE}/sound`
const CAPTIONS = `${PAGE}/captions`
const TRANSCRIPT = `${PAGE}/transcript`
const GENERAL = `${PAGE}/general`
const EN_ZH = { source: 'en', target: 'zh' }
const ZH_EN = { source: 'zh', target: 'en' }
const LOCAL = {
  id: 'local',
  name: 'Example Local',
  kind: 'local',
  languages: [ZH_EN, EN_ZH, { source: 'ja', target: 'zh' }],
  offline: true,
  status: 'ready'
}
const CLOUD = { ...LOCAL, id: 'cloud', name: 'Example', kind: 'cloud', service: 'Example Cloud', offline: false }
const MB = 1024 ** 2
const HEARS = {
  engineId: 'local',
  role: 'recognition',
  modelId: 'hears',
  name: 'Example Hears',
  bundleId: 'hears-files',
  languages: ['zh', 'en'],
  selected: true,
  recommended: true,
  measured: true
}
const TRANSLATES = {
  ...HEARS,
  role: 'translation',
  modelId: 'translates',
  name: 'Example Translates',
  bundleId: 'translates-files'
}
const MISSING = { status: 'not_downloaded', percent: 0 }
const READY = { status: 'ready', percent: 100 }
const HEADSET = { kind: 'audioinput', deviceId: 'headset', label: 'Example headset', groupId: 'headset' }
const BUILT_IN = { kind: 'audioinput', deviceId: 'built-in', label: 'Built-in microphone', groupId: 'built-in' }
const SCREEN = { x: 0, y: 0, width: 1440, height: 900 }
const USUAL_PLACE: CaptionPlace = {
  workArea: SCREEN,
  anchor: { x: 259, y: 724, width: 922, height: 160 },
  width: null,
  moved: false
}

let enabled: boolean
let engines: object[]
let models: object[]
let diskFreeBytes: number
let microphone: { permission: string; capture: string }
let devices: object[]
let sequence = 1

const button = (name: string | RegExp) => screen.findByRole('button', { name })
const requestsTo = (name: string) => captionIpc.requestsTo(name)
const read = (key: Parameters<typeof storedPreferences.read>[0]) => storedPreferences.read(key)
/** The main process shares how far each model is. */
const modelStatus = (hears: object, translates: object) =>
  act(async () =>
    MockUseCacheUtils.setSharedCacheValue('local_model.statuses', {
      'hears-files': hears,
      'translates-files': translates
    } as never)
  )
const microphoneState = (change: Partial<typeof microphone>) =>
  act(async () =>
    captionIpc.emit('ai.interpretation.microphone.state_changed', (microphone = { ...microphone, ...change }))
  )
const places = () => requestsTo('ai.interpretation.caption_window.set_place') as PlaceChange[]

async function session(phase: Parameters<typeof stateOf>[0], rest: object = {}) {
  await act(async () =>
    captionIpc.emit('ai.interpretation.session_event', {
      type: 'state',
      sequence: ++sequence,
      state: stateOf(phase, rest),
      clock: { elapsedMs: 0, running: true }
    })
  )
}

beforeAll(() => {
  // The pages load when someone opens them.
  configure({ asyncUtilTimeout: 5_000 })
  // jsdom has no layout: the small screen is half as wide as the real one.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly callback: (entries: object[]) => void) {}
      observe() {
        this.callback([{ contentRect: { width: SCREEN.width / 2 } }])
      }
      unobserve() {}
      disconnect() {}
    }
  )
  // jsdom has no PointerEvent, so testing-library would drop the coordinates.
  vi.stubGlobal('PointerEvent', MouseEvent)
  // The sample captions stand still.
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.scrollIntoView = vi.fn()
})

let bridge: { dispose(): void }
let plugins: { dispose(): void }[]
beforeEach(async () => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
  await i18n.changeLanguage('en-US')
  enabled = true
  engines = [LOCAL, CLOUD]
  models = []
  diskFreeBytes = 9000 * MB
  microphone = { permission: 'granted', capture: 'off' }
  devices = [{ ...BUILT_IN, deviceId: 'default' }, BUILT_IN, HEADSET]
  const enumerateDevices = async () => devices
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: Object.assign(new EventTarget(), { enumerateDevices })
  })
  MockUseCacheUtils.resetMocks()
  // The shared mock of the selector does not follow changes.
  vi.mocked(useSharedCacheSelector).mockImplementation((keys, select) =>
    select(keys.map((key) => useSharedCacheValue(key)) as never)
  )
  providers.list = []
  storedPreferences.values = {}
  preferenceService.clearCache()
  captionIpc.reset()
  captionIpc.answer('system.get_fonts', () => [])
  const item = () => ({
    id: LIVE_INTERPRETER_PLUGIN_ID,
    version: '0.0.1',
    builtin: true,
    source: 'builtin',
    display: { displayName: 'Live Interpretation' },
    installState: enabled ? 'installed-enabled' : 'installed-disabled',
    runtimeState: enabled ? 'active' : 'dormant',
    generation: 1,
    revision: 1,
    skills: [],
    mcpServers: []
  })
  captionIpc.answer('plugin.list', () => [item()])
  captionIpc.answer('plugin.catalog', () => [item()])
  captionIpc.answer('plugin.get', item)
  captionIpc.answer('plugin.set_enabled', (input) => {
    enabled = (input as { enabled: boolean }).enabled
    return item()
  })
  captionIpc.answer('ai.interpretation.engine.list', () => engines)
  captionIpc.answer('ai.interpretation.engine.list_models', () => models)
  captionIpc.answer('ai.interpretation.microphone.get_state', () => microphone)
  captionIpc.answer('ai.interpretation.spoken.get_state', () => ({}))
  captionIpc.answer('local_model.list', () => ({
    host: { diskFreeBytes },
    models: [
      { id: 'hears-files', weightBytes: 200 * MB, display: { revision: '689ff18c584d29910da37b6fe904db0c1489c9d1' } },
      { id: 'translates-files', weightBytes: 1000 * MB, display: { revision: 'main' } }
    ]
  }))
  captionIpc.answer('ai.interpretation.session.get_snapshot', () => ({
    ...snapshot('running'),
    state: { phase: 'idle' }
  }))
  captionIpc.answer('ai.interpretation.transcript.list', () => [])
  captionIpc.answer('ai.interpretation.caption_window.get_place', () => USUAL_PLACE)
  captionIpc.answer('ai.interpretation.caption_window.set_place', (input) => {
    const { box, width } = input as PlaceChange
    return { workArea: SCREEN, anchor: box ?? USUAL_PLACE.anchor, width, moved: box !== null }
  })
  bridge = attachPluginI18nBridge(uiPluginRegistry)
  plugins = getBuiltinUiPlugins().map((plugin) => uiPluginRegistry.registerPlugin(plugin, { enabled: false }))
})
afterEach(() => {
  cleanup()
  for (const plugin of plugins) plugin.dispose()
  bridge.dispose()
  vi.restoreAllMocks()
})

describe('while the plugin is off', () => {
  it('only says so and offers to switch it on', async () => {
    enabled = false
    openAt(PAGE)
    expect(await screen.findByText('Live Interpretation is off')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Captions' })).toBeNull()
    expect(requestsTo('ai.interpretation.engine.list')).toHaveLength(0)

    await userEvent.click(await button('Turn on'))
    expect(requestsTo('plugin.set_enabled')).toEqual([{ pluginId: LIVE_INTERPRETER_PLUGIN_ID, enabled: true }])
    expect(await button('Start')).toBeEnabled()
    expect(screen.queryByText('Live Interpretation is off')).toBeNull()
  })

  it('leads from the address of a topic to the page that says so', async () => {
    enabled = false
    const { address } = openAt(CAPTIONS)
    expect(await screen.findByText('Live Interpretation is off')).toBeVisible()
    expect(address()).toBe(PAGE)
  })
})

describe('the icon in Launchpad', () => {
  const icon = () => uiPluginRegistry.getExtensions(appLaunchpadPageSlot).at(0)?.contribution

  it('is there only while the plugin is on', async () => {
    enabled = false
    openAt(PAGE)
    expect(await screen.findByText('Live Interpretation is off')).toBeVisible()
    expect(icon()).toBeUndefined()
    await userEvent.click(await button('Turn on'))
    await waitFor(() => expect(icon()).toBeDefined())
  })

  it('is there after a start of the app, opens a session and shows whether one is active', async () => {
    // The host of the window activates the plugins that were on.
    openPages([PAGE], CherryPluginUiHostProvider)
    await waitFor(() => expect(icon()).toBeDefined())
    icon()!.run!()
    expect(requestsTo('ai.interpretation.caption_window.open_session')).toHaveLength(1)

    const { result: running } = renderHook(() => icon()!.useRunning!())
    expect(running.current).toBe(false)
    await session('paused', { reason: 'user' })
    expect(running.current).toBe(true)
    await session('stopped')
    expect(running.current).toBe(false)
  })
})

describe('the first page', () => {
  it('offers to set the shortcut beside Start', async () => {
    openAt(PAGE)
    await userEvent.click(await button('Start or stop interpretation: Set shortcut'))
    expect(requestsTo('navigation.open_route_in_main')).toEqual([
      { path: '/settings/shortcut?command=interpretation.toggle' }
    ])
  })

  it('shows the shortcut beside Start once it is set', async () => {
    storedPreferences.values = { 'shortcut.interpretation.toggle': { binding: ['Alt', 'L'], enabled: true } }
    openAt(PAGE)
    expect(await screen.findByRole('img', { name: /^Start or stop interpretation: .*L$/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Start or stop interpretation: Set shortcut' })).toBeNull()
  })

  it('shows what is set and has no page for permissions that nobody asks for', async () => {
    openAt(PAGE)
    const preview = await screen.findByRole('img', { name: 'Caption preview' })
    expect(preview).toBeVisible()
    expect(within(preview).queryByText(/audio/i)).toBeNull()
    expect(await button('Engine Example Local On this computer')).toBeVisible()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Languages and engine' })).toHaveAccessibleDescription(
        'On this computer · Chinese ⇄ English'
      )
    )
    expect(screen.getByRole('button', { name: 'Captions' })).toHaveAccessibleDescription(
      'Dark · Original and translation · 28'
    )
    expect(screen.queryByRole('button', { name: 'Permissions' })).toBeNull()
  })

  it('says whether translations are read aloud, and why none is', async () => {
    const spoken = (state: SpokenTranslationState) =>
      act(async () => captionIpc.emit('ai.interpretation.spoken.state_changed', state))
    openAt(PAGE)
    const row = await button('Spoken translation')
    await waitFor(() => expect(row).toHaveAccessibleDescription('Disabled'))
    // Nobody misses a voice while reading is off.
    await spoken({ problem: { reason: 'voice-unavailable', language: 'zh' } })
    expect(screen.queryByRole('button', { name: 'One language cannot be read aloud' })).toBeNull()

    await act(() => preferenceService.set('feature.interpretation.spoken.enabled', true))
    expect(row).toHaveAccessibleDescription('Enabled')
    expect(await button('One language cannot be read aloud')).toBeVisible()
    await spoken({ problem: { reason: 'hears-own-sound' } })
    expect(await button('Nothing is read aloud')).toBeVisible()
    await spoken({})
    expect(screen.queryByRole('button', { name: 'Nothing is read aloud' })).toBeNull()
  })

  it('starts with the chosen engine and languages, and stops', async () => {
    storedPreferences.values = {
      'feature.interpretation.engine': 'cloud',
      'feature.interpretation.languages': { first: 'ja', second: 'zh', twoWay: false }
    }
    openAt(PAGE)
    // Where the sound goes is visible before the start.
    expect(await screen.findByText('Audio is sent to Example Cloud', { selector: 'p' })).toBeVisible()
    expect(within(screen.getByRole('img', { name: 'Caption preview' })).getByText('Example Cloud')).toBeVisible()
    await userEvent.click(await button('Start'))
    expect(requestsTo('ai.interpretation.session.start')).toEqual([
      { engineId: 'cloud', directions: [{ source: 'ja', target: 'zh' }] }
    ])

    await session('running')
    await userEvent.click(await button('Stop'))
    expect(requestsTo('ai.interpretation.session.stop')).toEqual([{ sessionId: SESSION }])
    await session('stopped')
    expect(await button('Start')).toBeEnabled()
  })

  it('says why a session did not start', async () => {
    captionIpc.answer('ai.interpretation.session.start', () => {
      throw new IpcError(interpretationErrorCodes.busy, 'busy')
    })
    openAt(PAGE)
    await userEvent.click(await button('Start'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Another recording or interpretation is still running.')
  })

  it('says why the last session broke off, until the next one starts', async () => {
    openAt(PAGE)
    await button('Start')
    await session('failed', { reason: 'microphone_permission' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Microphone permission is required')
    await userEvent.click(await button('Open system settings'))
    expect(requestsTo('ai.interpretation.microphone.open_settings')).toHaveLength(1)
    expect(await button('Start')).toBeEnabled()

    await session('starting')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('takes the engine that still lacks its models before a demonstration', async () => {
    engines = [
      { ...LOCAL, id: 'demo', name: 'Demo', demo: true },
      { ...LOCAL, status: 'needs-download' }
    ]
    openAt(PAGE)
    expect(await button('Engine Example Local On this computer')).toBeVisible()
    expect(await button('Start')).toBeDisabled()
  })

  it.each([
    ['no engine is installed', [], 'No interpretation engine is installed.'],
    // Sound leaves this computer only after someone chose that.
    ['only a cloud engine exists', [CLOUD], 'No engine has been chosen.']
  ])('cannot start when %s', async (_case, installed, reason) => {
    engines = installed
    openAt(PAGE)
    expect(await screen.findByRole('alert')).toHaveTextContent(reason)
    expect(await button('Start')).toBeDisabled()
  })
})

describe('languages and engine', () => {
  it('compares the engines and uses the chosen one', async () => {
    openAt(RECOGNITION)
    const local = await screen.findByRole('radio', { name: 'Example Local' })
    expect(local).toBeChecked()
    expect(local.closest('label')).toHaveTextContent(/Audio stays on this computer.*Works without a connection/)
    const cloud = screen.getByRole('radio', { name: 'Example' })
    expect(cloud.closest('label')).toHaveTextContent(/Audio is sent to Example Cloud.*Needs a connection/)

    await userEvent.click(cloud)
    await waitFor(() => expect(read('feature.interpretation.engine')).toBe('cloud'))
    expect(cloud).toBeChecked()
  })

  it('exchanges the languages and falls back to one way when only that is possible', async () => {
    openAt(RECOGNITION)
    await userEvent.click(await button('Swap languages'))
    await waitFor(() =>
      expect(read('feature.interpretation.languages')).toEqual({ first: 'en', second: 'zh', twoWay: true })
    )
    await userEvent.click(screen.getByRole('combobox', { name: 'First language: English' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Japanese' }))
    await waitFor(() =>
      expect(read('feature.interpretation.languages')).toEqual({ first: 'ja', second: 'zh', twoWay: false })
    )
    expect(screen.getByRole('radio', { name: 'Both ways' })).toBeDisabled()
  })

  it('changes a running session, and keeps the languages only if the session took them', async () => {
    openAt(RECOGNITION)
    await button('Swap languages')
    await session('running', { directions: [ZH_EN, EN_ZH] })
    captionIpc.answer('ai.interpretation.session.set_directions', () => {
      throw new IpcError(interpretationErrorCodes.language_unsupported, 'no')
    })
    await userEvent.click(await button('Swap languages'))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(read('feature.interpretation.languages')).toMatchObject({ first: 'zh', second: 'en' })

    captionIpc.answer('ai.interpretation.session.set_directions', () => undefined)
    await userEvent.click(await button('Swap languages'))
    expect(requestsTo('ai.interpretation.session.set_directions').at(-1)).toMatchObject({ directions: [EN_ZH, ZH_EN] })
    await waitFor(() => expect(read('feature.interpretation.languages')).toMatchObject({ first: 'en', second: 'zh' }))
  })
})

describe('engines in the cloud', () => {
  const BEIJING = {
    ...CLOUD,
    id: 'beijing',
    service: 'Example Cloud (Beijing)',
    providerId: 'example-cn',
    pricingUrl: 'https://example.com/prices',
    status: 'needs-key'
  }
  const SINGAPORE = { ...BEIJING, id: 'singapore', service: 'Example Cloud (Singapore)', providerId: 'example-intl' }
  const opened = () => requestsTo('navigation.open_route_in_main')

  it('leads to the setup until one has a key, and then shows that one', async () => {
    engines = [LOCAL, BEIJING, SINGAPORE]
    openAt(RECOGNITION)
    expect(await screen.findByText('Engine in the cloud')).toBeVisible()
    expect(screen.queryByRole('radio', { name: 'Example' })).toBeNull()
    await userEvent.click(await button('Open provider settings: Example Cloud (Singapore)'))
    expect(opened()).toEqual([{ path: '/settings/provider?id=example-intl' }])

    engines = [LOCAL, BEIJING, { ...SINGAPORE, status: 'ready' }]
    await act(async () => providers.change([{ id: 'example-intl' }]))
    const engine = await screen.findByRole('radio', { name: 'Example' })
    expect(engine).toHaveAccessibleDescription('Audio is sent to Example Cloud (Singapore)')
    expect(screen.queryByText('Engine in the cloud')).toBeNull()
  })

  it('tells what both ways cost and leads to the prices', async () => {
    engines = [LOCAL, { ...BEIJING, status: 'ready' }]
    openAt(RECOGNITION)
    expect(await screen.findByText(/Both ways costs about twice as much/)).toBeVisible()
    const prices = screen.getByRole('link', { name: 'Prices' })
    expect(prices).toHaveAttribute('href', 'https://example.com/prices')
    await userEvent.click(prices)
    expect(screen.getByRole('radio', { name: 'Example Local' })).toBeChecked()
  })

  it.each([
    ['has no key', 'needs-key', 'The interpretation engine needs an API key.'],
    [
      'has an address without interpretation',
      'unsupported-provider',
      'The address in the provider settings does not offer live interpretation.'
    ]
  ])('leads to the settings of the chosen engine when it %s', async (_case, status, reason) => {
    engines = [LOCAL, { ...BEIJING, status }]
    storedPreferences.values = { 'feature.interpretation.engine': 'beijing' }
    openAt(PAGE)
    expect(await screen.findByRole('alert')).toHaveTextContent(reason)
    expect(await button('Start')).toBeDisabled()
    await userEvent.click(await button('Open provider settings'))
    expect(opened()).toEqual([{ path: '/settings/provider?id=example-cn' }])
  })

  it('leads to the settings of the engine that failed, and only when they can help', async () => {
    openAt(PAGE)
    await button('Start')
    const { id, name, kind, service, providerId } = SINGAPORE
    const engine = { id, name, kind, service, providerId }
    await session('failed', { reason: 'no_credit', engine })
    expect(await screen.findByRole('alert')).toHaveTextContent('The account has no credit left')
    expect(screen.queryByRole('button', { name: 'Open provider settings' })).toBeNull()

    await session('failed', { reason: 'key_invalid', engine })
    await userEvent.click(await button('Open provider settings'))
    expect(opened()).toEqual([{ path: '/settings/provider?id=example-intl' }])
  })

  it('says that captions wait when both languages are written alike', async () => {
    const languages = ['de', 'en', 'zh'].flatMap((source) =>
      ['de', 'en', 'zh'].filter((target) => target !== source).map((target) => ({ source, target }))
    )
    engines = [{ ...LOCAL, languages }]
    storedPreferences.values = { 'feature.interpretation.languages': { first: 'de', second: 'en', twoWay: true } }
    openAt(RECOGNITION)
    const panel = within(await screen.findByRole('region', { name: 'Languages' }))
    const note = { name: /^These two languages are written alike\./ }
    await userEvent.hover(panel.getByRole('button', note))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('These two languages are written alike.')

    await userEvent.click(screen.getByRole('combobox', { name: 'Second language: English' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Chinese' }))
    await waitFor(() => expect(panel.queryByRole('button', note)).toBeNull())
  })
})

describe('the local models', () => {
  const row = (name: string) => within(screen.getByRole('group', { name }))
  const downloads = () => requestsTo('local_model.download')

  beforeEach(async () => {
    engines = [{ ...LOCAL, status: 'needs-download' }]
    models = [HEARS, TRANSLATES]
    await modelStatus(MISSING, MISSING)
  })

  it('installs only what is missing', async () => {
    await modelStatus(READY, { ...MISSING, remainingDownloadBytes: 700 * MB })
    openAt(PAGE)
    expect(await screen.findByRole('alert')).toHaveTextContent('The local model has not been downloaded yet.')
    await userEvent.click(await button('Install (700 MB)'))
    await waitFor(() => expect(downloads()).toEqual([{ id: 'translates-files' }]))
  })

  it.each([
    ['before', MISSING],
    ['after', READY]
  ])('tells the size of a model %s the installation, and its version on hover', async (_when, status) => {
    await modelStatus(status, status)
    openAt(RECOGNITION)
    await userEvent.hover(await screen.findByText('200 MB'))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Version 689ff18')
  })

  it('takes no branch name for a version', async () => {
    openAt(RECOGNITION)
    await userEvent.hover(await screen.findByText('1000 MB'))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('leaves out what an earlier download has kept', async () => {
    await modelStatus({ ...MISSING, keptBytes: 150 * MB }, READY)
    openAt(RECOGNITION)
    expect(await button('Install (50 MB)')).toBeVisible()
    expect(row('Recognition').getByText('Paused · 150 MB kept')).toBeVisible()
  })

  it('downloads nothing while the disk is too full, and looks again before it does', async () => {
    diskFreeBytes = 300 * MB
    openAt(RECOGNITION)
    expect(await screen.findByText('This needs 1.2 GB, but only 300 MB is free on the disk.')).toBeVisible()
    await userEvent.click(await button(/^Install/))
    await waitFor(() => expect(requestsTo('local_model.list').length).toBeGreaterThan(1))
    expect(downloads()).toHaveLength(0)

    diskFreeBytes = 9000 * MB
    await userEvent.click(await button(/^Install/))
    await waitFor(() => expect(downloads()).toEqual([{ id: 'hears-files' }, { id: 'translates-files' }]))
    expect(screen.queryByText(/^This needs/)).toBeNull()
  })

  it('follows each download, can cancel it, and is ready on its own afterwards', async () => {
    openAt(RECOGNITION)
    await button(/^Install/)
    engines = [{ ...LOCAL, status: 'installing' }]
    await modelStatus({ status: 'downloading', percent: 41.6 }, { status: 'downloading', percent: 5 })
    expect(
      await screen.findByText('The local model is still being installed.', { selector: '[role=status]' })
    ).toBeVisible()
    expect(row('Recognition').getByText('42%')).toBeVisible()
    expect(row('Translation').getByText('5%')).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Install/ })).toBeNull()
    expect(document.querySelector('.lucide-triangle-alert')).toBeNull()

    await userEvent.click(await button('Cancel installation'))
    expect(requestsTo('local_model.cancel')).toEqual([{ id: 'hears-files' }, { id: 'translates-files' }])

    const asked = requestsTo('ai.interpretation.engine.list').length
    await modelStatus({ status: 'downloading', percent: 80 }, { status: 'downloading', percent: 60 })
    expect(requestsTo('ai.interpretation.engine.list')).toHaveLength(asked)

    engines = [LOCAL]
    await modelStatus(READY, READY)
    await waitFor(() => expect(screen.queryByText('The local model is still being installed.')).toBeNull())
    expect(row('Recognition').getByText('Installed')).toBeVisible()
    expect(screen.queryByRole('button', { name: /install/i })).toBeNull()
  })

  it('names what went wrong with a model and offers to try again', async () => {
    await modelStatus(
      { status: 'downloading', percent: 5 },
      { status: 'error', percent: 0, errorCode: 'insufficient_disk' }
    )
    openAt(RECOGNITION)
    expect(await screen.findByRole('alert')).toHaveTextContent('Example Translates could not be downloaded.')
    expect(screen.queryByText('The local model has not been downloaded yet.')).toBeNull()
    expect(screen.getByText('Not enough disk space')).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Install/ })).toBeNull()
    await userEvent.click(await button('Retry'))
    await waitFor(() => expect(downloads()).toEqual([{ id: 'translates-files' }]))
  })

  it.each([
    ['unsupported-platform', 'The local models do not run on this operating system.'],
    ['unsupported-architecture', 'The local models do not run on the processor of this computer.'],
    ['unsupported-version', 'The local models need a newer version of macOS. Update the system to use them.']
  ])('says why this computer cannot use them: %s', async (reason, words) => {
    engines = [{ ...LOCAL, status: 'unsupported' }]
    models = [HEARS, { ...TRANSLATES, unusable: ['unsupported-language', reason] }]
    openAt(PAGE)
    expect(await screen.findByRole('alert')).toHaveTextContent(words)
    expect(await button('Start')).toBeDisabled()
    expect(screen.queryByRole('button', { name: /^Install/ })).toBeNull()

    await userEvent.click(await button('Languages and engine'))
    expect(await screen.findByRole('radio', { name: 'Example Local' })).toBeDisabled()
    expect(screen.getAllByText(words)).toHaveLength(2)
    // A choice would not help.
    expect(screen.queryByText('Example Hears')).toBeNull()
  })

  it.each([
    ['segment-only', 'Example Slow writes only after a pause in speech, too late for captions. Choose another model.'],
    ['unsupported-language', 'Example Slow cannot be used for interpretation here. Choose another model.']
  ])('names the chosen model that does not fit, and offers the others: %s', async (reason, words) => {
    engines = [{ ...LOCAL, status: 'unsupported' }]
    const slow = { ...HEARS, modelId: 'slow', name: 'Example Slow', bundleId: 'slow-files', unusable: [reason] }
    const notChosen = { ...HEARS, modelId: 'old', selected: false, unusable: ['unsupported-platform'] }
    models = [notChosen, slow, { ...HEARS, selected: false }, TRANSLATES]
    openAt(RECOGNITION)
    expect(await screen.findByRole('alert')).toHaveTextContent(words)
    await userEvent.click(await screen.findByRole('radio', { name: 'Example Hears' }))
    expect(read('feature.interpretation.local.recognition_model')).toBe('hears')
  })

  it('offers a choice only between models that work here', async () => {
    const other = { ...TRANSLATES, modelId: 'other', name: 'Example Other', bundleId: 'other', selected: false }
    models = [
      HEARS,
      { ...HEARS, modelId: 'segments', name: 'Example Segments', selected: false, unusable: ['segment-only'] },
      TRANSLATES,
      other
    ]
    openAt(RECOGNITION)
    expect(await screen.findByText('Example Hears')).toBeVisible()
    await userEvent.click(await button('Manage local models'))
    expect(requestsTo('navigation.open_route_in_main')).toEqual([{ path: '/settings/local-models' }])
    expect(screen.queryByText('Example Segments')).toBeNull()
    // One model leaves nothing to choose.
    expect(row('Recognition').queryByRole('radio')).toBeNull()
    expect(row('Translation').getByRole('radio', { name: 'Example Translates' })).toBeChecked()

    await userEvent.click(row('Translation').getByRole('radio', { name: 'Example Other' }))
    await waitFor(() => expect(read('feature.interpretation.local.translation_model')).toBe('other'))
  })
})

describe('sound', () => {
  const device = (name: string) => screen.findByRole('radio', { name })
  const heard = (level: number) => act(async () => captionIpc.emit('ai.interpretation.microphone.level', level))

  it('chooses the microphone and says when the chosen one is gone', async () => {
    openAt(SOUND)
    expect(await device('Follow system (Built-in microphone)')).toBeChecked()
    await userEvent.click(await device('Example headset'))
    await waitFor(() => expect(read('feature.interpretation.microphone.device_id')).toBe('headset'))
    expect(await device('Example headset')).toBeChecked()

    devices = [BUILT_IN]
    await act(async () => void navigator.mediaDevices.dispatchEvent(new Event('devicechange')))
    expect(await device('The chosen microphone is not connected')).toBeChecked()
  })

  it('saves gain and sensitivity, with a way back to the default', async () => {
    openAt(SOUND)
    await userEvent.click(await screen.findByRole('switch', { name: 'Automatic gain' }))
    await waitFor(() => expect(read('feature.interpretation.microphone.auto_gain')).toBe(false))
    await userEvent.click(screen.getByRole('radio', { name: 'Noise-resistant' }))
    await waitFor(() => expect(read('feature.interpretation.microphone.sensitivity')).toBe('noise-resistant'))
    await userEvent.click(await button('Reset to default: Sensitivity'))
    await waitFor(() => expect(read('feature.interpretation.microphone.sensitivity')).toBe('sensitive'))
  })

  it('leads to the system settings when the permission is missing', async () => {
    microphone = { permission: 'denied', capture: 'off' }
    openAt(SOUND)
    expect(await screen.findByRole('alert')).toHaveTextContent('Microphone permission is required')
    await userEvent.click(await button('Open system settings'))
    expect(requestsTo('ai.interpretation.microphone.open_settings')).toHaveLength(1)

    await microphoneState({ permission: 'granted' })
    expect(await screen.findByText('The system allows the microphone')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows the level of the running session and what counted as speech', async () => {
    captionIpc.answer('ai.interpretation.session.get_snapshot', () => snapshot('running', { listening: 'speech' }))
    openAt(SOUND)
    expect(await screen.findByText('Start or test the microphone to see the sound here.')).toBeVisible()
    await microphoneState({ capture: 'on' })
    await heard(0.6)
    expect(await screen.findByRole('meter', { name: 'Input level' })).toHaveAttribute('aria-valuenow', '60')
    expect(screen.getByText('Other sounds')).toBeVisible()
    // The session has the microphone.
    expect(screen.queryByRole('button', { name: 'Test microphone' })).toBeNull()

    await microphoneState({ capture: 'off' })
    expect(screen.queryByRole('meter')).toBeNull()
  })

  it('tests the chosen microphone until another one is chosen', async () => {
    storedPreferences.values = { 'feature.interpretation.microphone.device_id': 'headset' }
    const test = vi.spyOn(voiceService, 'testMicrophone').mockImplementation(async (signal, _id, onReady, onLevel) => {
      onReady([])
      onLevel(35)
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
    })
    openAt(SOUND)
    await userEvent.click(await button('Test microphone'))
    expect(test.mock.calls[0][1]).toBe('headset')
    expect(await screen.findByRole('meter')).toHaveAttribute('aria-valuenow', '35')
    // A test has no detector, so it does not claim to know speech.
    expect(screen.queryByText('Other sounds')).toBeNull()

    await userEvent.click(await device('Built-in microphone'))
    expect(await button('Test microphone')).toBeVisible()
    expect(test.mock.calls[0][0].aborted).toBe(true)
    expect(screen.queryByRole('meter')).toBeNull()
  })

  it('says why a test cannot listen', async () => {
    vi.spyOn(voiceService, 'testMicrophone').mockRejectedValue(new VoiceDomainError('busy'))
    openAt(SOUND)
    await userEvent.click(await button('Test microphone'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Another recording or interpretation')
    expect(await button('Test microphone')).toBeVisible()
  })
})

describe('the sound source', () => {
  const source = (name: string) => screen.findByRole('radio', { name })
  const chosen = () => read('feature.interpretation.audio_source')
  const checks = () => requestsTo('ai.interpretation.system_sound.begin_check')
  const systemLevel = (level: number) => act(async () => captionIpc.emit('ai.interpretation.system_sound.level', level))
  const systemState = (change: object) =>
    act(async () =>
      captionIpc.emit('ai.interpretation.system_sound.state_changed', (system = { ...system, ...change }))
    )
  let system: { supported: boolean; permission: string; capture: string; ownSound: string }
  /** Whether the system delivers the computer's sound. Without permission its track has ended. */
  let allowed: boolean

  beforeEach(() => {
    system = { supported: true, permission: 'unknown', capture: 'off', ownSound: 'unknown' }
    allowed = true
    captionIpc.answer('ai.interpretation.system_sound.get_state', () => system)
    captionIpc.answer('ai.interpretation.system_sound.begin_check', () => ({ checkId: SESSION }))
    captionIpc.answer('ai.interpretation.system_sound.finish_check', (input) => {
      const answer = input as { allowed: boolean; ownSoundExcluded: boolean }
      const ownSound = answer.ownSoundExcluded ? 'excluded' : 'included'
      return (system = {
        ...system,
        permission: answer.allowed ? 'granted' : 'denied',
        ...(answer.allowed && { ownSound })
      })
    })
    Object.assign(navigator.mediaDevices, {
      getDisplayMedia: async () => {
        const track = {
          readyState: allowed ? 'live' : 'ended',
          stats: { deliveredFrames: 1 },
          getSettings: () => ({ restrictOwnAudio: true }),
          stop: vi.fn()
        }
        return { getAudioTracks: () => [track], getTracks: () => [track] }
      }
    })
  })

  it('checks the permission when the computer is added, and keeps the choice', async () => {
    openAt(SOUND)
    expect(await source('Microphone')).toBeChecked()
    expect(checks()).toHaveLength(0)

    await userEvent.click(await source('Both'))
    expect(await screen.findByText("The system allows recording the computer's sound")).toBeVisible()
    expect(chosen()).toBe('both')
    expect(checks()).toHaveLength(1)
    expect(await button('Test microphone')).toBeVisible()

    // Known by now, so nothing interrupts what plays.
    await userEvent.click(await source('Microphone'))
    await userEvent.click(await source('Computer sound'))
    await waitFor(() => expect(chosen()).toBe('system'))
    expect(checks()).toHaveLength(1)
  })

  it('leaves out the microphone when only the computer is heard, but not the gain', async () => {
    storedPreferences.values = { 'feature.interpretation.audio_source': 'system' }
    openAt(SOUND)
    expect(await source('Computer sound')).toBeChecked()
    expect(screen.queryByRole('button', { name: 'Test microphone' })).toBeNull()
    expect(screen.queryByRole('radio', { name: 'Example headset' })).toBeNull()
    expect(screen.getByRole('switch', { name: 'Automatic gain' })).toBeVisible()
    // macOS cannot tell before the first check, and a page that opens must not start one.
    expect(screen.getByText('The permission is checked when interpretation starts')).toBeVisible()
    expect(checks()).toHaveLength(0)

    await userEvent.click(await button('Reset to default: Sound source'))
    await waitFor(() => expect(chosen()).toBe('microphone'))
    expect(await button('Test microphone')).toBeVisible()
  })

  it('leads to the system settings when the system refuses, and checks again', async () => {
    allowed = false
    openAt(SOUND)
    await userEvent.click(await source('Computer sound'))
    expect(await screen.findByRole('alert')).toHaveTextContent("Permission to record the computer's sound is required.")
    await userEvent.click(await button('Open system settings'))
    expect(requestsTo('ai.interpretation.system_sound.open_settings')).toHaveLength(1)

    allowed = true
    await userEvent.click(await button('Check permission'))
    expect(await screen.findByText("The system allows recording the computer's sound")).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says what this computer cannot do', async () => {
    system = { ...system, supported: false }
    openAt(SOUND)
    expect(await source('Computer sound')).toBeDisabled()
    expect(await source('Both')).toBeDisabled()
    expect(screen.getByText("The computer's sound cannot be recorded on this computer.")).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says that the own sound of the application is heard where it cannot be left out', async () => {
    storedPreferences.values = { 'feature.interpretation.audio_source': 'both' }
    system = { ...system, permission: 'granted', ownSound: 'included' }
    openAt(SOUND)
    expect(await screen.findByText(/^Cherry Studio's own sound is heard as well/)).toBeVisible()
  })

  it('offers no other source while the main process does not answer', async () => {
    storedPreferences.values = { 'feature.interpretation.audio_source': 'system' }
    captionIpc.answer('ai.interpretation.system_sound.get_state', () => {
      throw new IpcError(interpretationErrorCodes.system_sound_unsupported, 'not here')
    })
    openAt(SOUND)
    expect(await button('Test microphone')).toBeVisible()
    expect(screen.queryByRole('radio', { name: 'Computer sound' })).toBeNull()
  })

  it('frees the microphone from a test before it checks', async () => {
    let free = false
    vi.spyOn(voiceService, 'testMicrophone').mockImplementation(async (signal, _id, onReady) => {
      onReady([])
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => setTimeout(resolve, 20)))
      free = true
    })
    captionIpc.answer('ai.interpretation.system_sound.begin_check', () => {
      if (!free) throw new IpcError(interpretationErrorCodes.busy, 'busy')
      return { checkId: SESSION }
    })
    openAt(SOUND)
    await userEvent.click(await button('Test microphone'))
    await userEvent.click(await source('Both'))
    expect(await screen.findByText("The system allows recording the computer's sound")).toBeVisible()
  })

  it('leaves a running session alone and shows both of its levels', async () => {
    storedPreferences.values = { 'feature.interpretation.audio_source': 'both' }
    system = { ...system, permission: 'granted', capture: 'on', ownSound: 'excluded' }
    captionIpc.answer('ai.interpretation.session.get_snapshot', () => snapshot('running', { listening: 'speech' }))
    openAt(SOUND)
    expect(await screen.findByText('A change applies the next time you start.')).toBeVisible()
    await microphoneState({ capture: 'on' })
    await systemLevel(0.7)
    await act(async () => captionIpc.emit('ai.interpretation.microphone.level', 0.2))
    expect(await screen.findByRole('meter', { name: 'Input level' })).toHaveAttribute('aria-valuenow', '20')
    expect(screen.getByRole('meter', { name: 'Computer sound' })).toHaveAttribute('aria-valuenow', '70')

    await systemState({ permission: 'unknown' })
    await userEvent.click(await source('Microphone'))
    await userEvent.click(await source('Computer sound'))
    await waitFor(() => expect(chosen()).toBe('system'))
    expect(checks()).toHaveLength(0)
    expect(screen.queryByRole('button', { name: 'Check permission' })).toBeNull()
  })

  it('shows the picture of the computer alone when the microphone is off', async () => {
    storedPreferences.values = { 'feature.interpretation.audio_source': 'system' }
    system = { ...system, permission: 'granted', capture: 'on', ownSound: 'excluded' }
    captionIpc.answer('ai.interpretation.session.get_snapshot', () => snapshot('running', { listening: 'speech' }))
    openAt(SOUND)
    expect(await screen.findByText('Start interpretation to see the sound here.')).toBeVisible()
    await systemLevel(0.5)
    expect(await screen.findByText('Other sounds')).toBeVisible()
  })

  it('tells on the first page what is heard and what is missing', async () => {
    storedPreferences.values = { 'feature.interpretation.audio_source': 'system' }
    microphone = { permission: 'denied', capture: 'off' }
    openAt(PAGE)
    expect(await screen.findByText('Computer sound · Sensitive')).toBeVisible()
    // Nothing needs the microphone.
    const warning = (name: string) => screen.queryByRole('button', { name })
    expect(warning('Microphone permission is required for live interpretation.')).toBeNull()
    await systemState({ permission: 'denied' })
    expect(warning("Permission to record the computer's sound is required.")).toBeVisible()

    captionIpc.answer('ai.interpretation.session.start', () => {
      throw new IpcError(interpretationErrorCodes.system_sound_permission, 'denied')
    })
    await userEvent.click(await button('Start'))
    expect(await screen.findByRole('alert')).toHaveTextContent("Permission to record the computer's sound is required.")
    await userEvent.click(await button('Open system settings'))
    expect(requestsTo('ai.interpretation.system_sound.open_settings')).toHaveLength(1)
  })
})

describe('captions', () => {
  const captions = () => button('Move the captions')
  const chosenSpot = () =>
    within(screen.getByRole('radiogroup', { name: 'Position' }))
      .getAllByRole<HTMLInputElement>('radio')
      .find(({ checked }) => checked)?.ariaLabel
  /** Moves the pointer on the small screen, which shows two pixels as one. */
  const drag = (target: Element, x: number, y: number) => {
    fireEvent.pointerDown(target, { button: 0, clientX: 300, clientY: 300 })
    fireEvent.pointerMove(target, { clientX: 300 + x, clientY: 300 + y })
  }

  it('saves the place once, when the captions are dropped, and pulls them into a corner', async () => {
    openAt(CAPTIONS)
    const box = await captions()
    drag(box, 120, -340)
    expect(places()).toHaveLength(0)
    expect(chosenSpot()).toBe('Top right')
    fireEvent.pointerUp(box)
    expect(places()).toEqual([{ box: { x: 502, y: 16, width: 922, height: 160 }, width: null }])
  })

  it('forgets a drag that Escape ends', async () => {
    openAt(CAPTIONS)
    const box = await captions()
    drag(box, 0, -340)
    fireEvent.keyDown(box, { key: 'Escape' })
    fireEvent.pointerUp(box)
    expect(chosenSpot()).toBe('Bottom center')
    expect(places()).toHaveLength(0)
  })

  it('moves with the arrow keys, further with Shift', async () => {
    openAt(CAPTIONS)
    ;(await captions()).focus()
    await userEvent.keyboard('{ArrowLeft}{Shift>}{ArrowUp}{/Shift}')
    expect(places().map(({ box }) => [box!.x, box!.y])).toEqual([
      [249, 724],
      [249, 684]
    ])
  })

  it('widens centred captions on both sides and others only where the handle is', async () => {
    openAt(CAPTIONS)
    await captions()
    const handle = () => document.querySelectorAll('[data-slot=caption-width-handle]')[1]
    drag(handle(), 36, 0)
    fireEvent.pointerUp(handle())
    // 72 pixels on each side: from 64 to 74 percent of the screen.
    expect(places().at(-1)).toEqual({ box: { x: 187, y: 724, width: 1066, height: 160 }, width: 74 })

    await userEvent.click(screen.getByRole('radio', { name: 'Bottom left' }))
    drag(handle(), -36, 0)
    fireEvent.pointerUp(handle())
    expect(places().at(-1)).toEqual({ box: { x: 16, y: 724, width: 994, height: 160 }, width: 69 })
  })

  it('counts every key press, also while an earlier one is still being saved', async () => {
    const answers: (() => void)[] = []
    openAt(CAPTIONS)
    const width = await screen.findByRole('slider', { name: 'Width' })
    captionIpc.answer('ai.interpretation.caption_window.set_place', (input) => {
      const { box, width } = input as PlaceChange
      const place = { ...USUAL_PLACE, anchor: box!, width, moved: true }
      return new Promise((resolve) => answers.push(() => resolve(place)))
    })
    width.focus()
    await userEvent.keyboard('{ArrowRight}{ArrowRight}')
    // The main process tells every window about the first change after the second one was made.
    const [first] = places()
    await act(async () =>
      captionIpc.emit('ai.interpretation.caption_window.place_changed', {
        ...USUAL_PLACE,
        anchor: first.box!,
        width: first.width,
        moved: true
      })
    )
    await userEvent.keyboard('{ArrowRight}')
    expect(places().map(({ width }) => width)).toEqual([65, 66, 67])
    await act(async () => answers.forEach((answer) => answer()))
    expect(width).toHaveAttribute('aria-valuetext', '67%')
    expect(chosenSpot()).toBe('Bottom center')
  })

  it('follows captions that were dragged on the screen itself', async () => {
    openAt(CAPTIONS)
    await captions()
    await act(async () =>
      captionIpc.emit('ai.interpretation.caption_window.place_changed', {
        ...USUAL_PLACE,
        anchor: { ...USUAL_PLACE.anchor, x: 16, y: 16 },
        moved: true
      })
    )
    expect(chosenSpot()).toBe('Top left')
  })

  it('offers the way back only for what was changed', async () => {
    openAt(CAPTIONS)
    await captions()
    expect(screen.queryByRole('button', { name: /^Reset to default/ })).toBeNull()

    screen.getByRole('slider', { name: 'Text size' }).focus()
    await userEvent.keyboard('{ArrowRight}')
    await waitFor(() => expect(read('feature.interpretation.caption.font_size')).toBe(29))
    await userEvent.click(screen.getByRole('radio', { name: 'Top left' }))
    await userEvent.click(await button('Reset to default: Text size'))
    await waitFor(() => expect(read('feature.interpretation.caption.font_size')).toBe(28))
    expect(screen.getByRole('slider', { name: 'Text size' })).toHaveFocus()

    await userEvent.click(await button('Reset to default: Position'))
    expect(places().at(-1)).toEqual({ box: null, width: null })
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Reset to default/ })).toBeNull())
  })
})

describe('font, colors and edge', () => {
  const swatches = (name: string) => within(screen.getByRole('group', { name }))
  const preset = (name: string) =>
    within(screen.getByRole('group', { name: 'Background' })).getByRole('radio', { name })
  const colors = () => [
    read('feature.interpretation.caption.translation_color'),
    read('feature.interpretation.caption.original_color'),
    read('feature.interpretation.caption.background_color')
  ]

  it('offers only fonts that this computer has and names the others', async () => {
    captionIpc.answer('system.get_fonts', () => ['Songti SC', '幼圆'])
    openAt(CAPTIONS)
    const font = async (name: string) =>
      within(await screen.findByRole('radiogroup', { name: 'Font' })).getByRole('radio', { name })
    expect(await screen.findByText('Not installed: Kai')).toBeVisible()
    expect(await font('Kai')).toBeDisabled()
    await userEvent.click(await font('Rounded'))
    expect(read('feature.interpretation.caption.font')).toBe('rounded')
    expect(await font('Serif')).toBeEnabled()
  })

  it('takes a color that is offered, and another preset brings its own colors back', async () => {
    openAt(CAPTIONS)
    await button('Move the captions')
    await userEvent.click(swatches('Translation color').getByRole('radio', { name: 'Yellow' }))
    await userEvent.click(swatches('Original color').getByRole('radio', { name: 'Blue' }))
    await userEvent.click(swatches('Background color').getByRole('radio', { name: 'Navy' }))
    expect(colors()).toEqual(['#ffe45c', '#bfe3ff', '#12324a'])
    // With colors of one's own, the preset in use leads back as well.
    expect(preset('Dark')).not.toBeChecked()

    await userEvent.click(await button('Reset to default: Original color'))
    expect(colors()).toEqual(['#ffe45c', '', '#12324a'])
    await userEvent.click(preset('Light'))
    expect(colors()).toEqual(['', '', ''])
  })

  it('saves a color from the picker once, also when the picker closes at once', async () => {
    openAt(CAPTIONS)
    const saved = vi.spyOn(storedPreferences.api, 'setMultiple')
    await userEvent.click(await button('Custom: Translation color'))
    const plane = await screen.findByRole('slider', { name: 'Color saturation and brightness' })
    plane.focus()
    await userEvent.keyboard('{Shift>}{ArrowDown}{ArrowDown}{ArrowDown}{/Shift}')
    expect(saved).not.toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(read('feature.interpretation.caption.translation_color')).toBe('#b3b3b3'))
    expect(saved).toHaveBeenCalledTimes(1)
    expect(await button('Custom: Translation color')).toHaveAttribute('aria-pressed', 'true')
  })

  it('draws the chosen edge', async () => {
    openAt(CAPTIONS)
    const edges = within(await screen.findByRole('radiogroup', { name: 'Edge' }))
    await userEvent.click(edges.getByRole('radio', { name: 'Shadow' }))
    expect(read('feature.interpretation.caption.edge')).toBe('shadow')
    await userEvent.click(await button('Reset to default: Edge'))
    expect(read('feature.interpretation.caption.edge')).toBe('none')
  })
})

describe('transcript', () => {
  const said = (id: string, startMs: number, source: string, translation: string, speaker?: CaptionSpeaker) =>
    segment(id, 1, source, {
      startMs,
      final: true,
      translation: { lang: 'zh', settled: translation, tentative: '' },
      ...(speaker && { speaker })
    })
  const SEGMENTS = [
    said('a', 2_000, 'The lockers run all night.', '借阅柜整晚都开着。', { id: 'one', number: 1, match: 'none' }),
    said('b', 6_000, 'Good.', '很好。', { id: 'one', number: 1, match: 'none' }),
    // The session ended before this one was finished.
    {
      ...said('c', 75_000, '', '谁付钱？', { id: 'two', number: 2, name: 'Mira', match: 'matched' }),
      final: false,
      source: { lang: 'en', settled: 'Who ', tentative: 'pays?' }
    }
  ]
  const GAP = { fromMs: 20_000, toMs: 32_000, reason: 'connection-lost' }

  it('keeps the last session to read and to copy', async () => {
    const user = userEvent.setup()
    captionIpc.answer('ai.interpretation.session.get_snapshot', () =>
      snapshot('stopped', { segments: SEGMENTS, gaps: [GAP as never], clock: { elapsedMs: 80_000, running: false } })
    )
    openAt(TRANSCRIPT)

    const list = within(await screen.findByRole('region', { name: 'Transcript' }))
    expect(list.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '00:02Speaker 1借阅柜整晚都开着。The lockers run all night.',
      '00:06很好。Good.',
      '00:20The connection was lost. 12 s have no captions.',
      '01:15Mira谁付钱？Who pays?'
    ])
    expect(screen.getByText('01:20 · 3 sentences')).toBeInTheDocument()

    await user.click(await button('Copy'))
    expect(await button('Copied')).toBeInTheDocument()
    expect(await navigator.clipboard.readText()).toBe(
      [
        '00:02 Speaker 1\nThe lockers run all night.\n借阅柜整晚都开着。',
        '00:06 Speaker 1\nGood.\n很好。',
        '00:20 The connection was lost. 12 s have no captions.',
        '01:15 Mira\nWho pays?\n谁付钱？'
      ].join('\n\n')
    )
  })

  const SECOND = 'b2a1c6de-0000-4000-8000-000000000002'
  const BROKEN = 'b2a1c6de-0000-4000-8000-000000000003'
  const HEAD = {
    sessionId: SESSION,
    startedAt: STARTED_AT,
    durationMs: 80_000,
    engine: { id: 'engine', name: 'Engine', kind: 'local' },
    directions: [EN_ZH, ZH_EN],
    segmentCount: 3,
    gapCount: 1
  }
  /** What the main process has on the disk. */
  let kept: { sessionId: string; gapCount?: number; unreadable?: true }[]
  const texts = (sessionId: string) => ({ ...HEAD, sessionId, segments: SEGMENTS, gaps: [GAP] })
  const changed = () => captionIpc.emit('ai.interpretation.transcript.changed', undefined)
  beforeEach(() => {
    kept = []
    captionIpc.answer('ai.interpretation.transcript.list', () => [...kept])
    captionIpc.answer('ai.interpretation.transcript.read', (input) => texts((input as typeof HEAD).sessionId))
    captionIpc.answer('ai.interpretation.transcript.delete', (input) => {
      const { sessionId } = input as typeof HEAD
      kept = kept.filter((item) => item.sessionId !== sessionId)
      if (sessionId === SESSION) {
        captionIpc.emit('ai.interpretation.session_event', { type: 'cleared', sequence: ++sequence })
      }
      changed()
    })
    captionIpc.answer('ai.interpretation.transcript.delete_all', () => {
      kept = []
      changed()
    })
  })
  const lastSession = (phase: 'stopped' | 'failed' = 'stopped') =>
    captionIpc.answer('ai.interpretation.session.get_snapshot', () =>
      snapshot(phase, { segments: SEGMENTS, gaps: [GAP as never], clock: { elapsedMs: 80_000, running: false } })
    )
  const list = () => screen.findByRole('region', { name: 'Kept transcripts' })
  const rows = async () =>
    within(await list())
      .queryAllByRole('listitem')
      .map((item) => item.textContent?.replaceAll('\u202f', ' '))
  const openPage = () => {
    openAt(TRANSCRIPT)
    render(<PopupHost />)
    return userEvent.setup()
  }
  const answer = async (title: string, name: string) => {
    const dialog = await screen.findByRole('dialog', { name: title })
    expect(dialog).toHaveTextContent("Notes and exported files stay. You can't undo this.")
    await userEvent.click(within(dialog).getByRole('button', { name }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  }

  it.each(['stopped', 'failed'] as const)('deletes the text of a session that %s, after asking', async (phase) => {
    lastSession(phase)
    const user = openPage()

    await user.click(await button('Delete'))
    await answer('Delete this transcript?', 'Cancel')
    expect(requestsTo('ai.interpretation.transcript.delete')).toEqual([])
    expect(screen.getByText('很好。')).toBeInTheDocument()

    await user.click(await button('Delete'))
    await answer('Delete this transcript?', 'Delete')
    expect(requestsTo('ai.interpretation.transcript.delete')).toEqual([{ sessionId: SESSION }])
    expect(screen.queryByText('很好。')).not.toBeInTheDocument()
    expect(screen.getByText('After a session, you can read here what was said.')).toBeInTheDocument()
    for (const name of ['Copy', 'Export', 'Delete']) expect(screen.queryByRole('button', { name })).toBeNull()
  })

  it('shows a session in which only gaps were told, and can delete it', async () => {
    captionIpc.answer('ai.interpretation.session.get_snapshot', () => snapshot('stopped', { gaps: [GAP as never] }))
    const user = openPage()
    expect(await screen.findByText('The connection was lost. 12 s have no captions.')).toBeInTheDocument()
    expect(await button('Export')).toBeEnabled()
    await user.click(await button('Delete'))
    await answer('Delete this transcript?', 'Delete')
    expect(screen.getByText('After a session, you can read here what was said.')).toBeInTheDocument()
  })

  it('keeps transcripts once someone switches it on, and says what that means', async () => {
    const user = openPage()
    const keep = await screen.findByRole('switch', { name: 'Keep transcripts on this computer' })
    expect(keep).not.toBeChecked()
    await user.click(keep)
    expect(keep).toBeChecked()
    expect(read('feature.interpretation.transcript.keep')).toBe('on')
    await user.click(keep)
    expect(read('feature.interpretation.transcript.keep')).toBe('off')

    const setting = within(screen.getByRole('region', { name: 'Keep transcripts on this computer' }))
    expect(setting.queryByText(/until you delete them/)).toBeNull()
    await user.click(setting.getByRole('button', { name: /backups/i }))
    const explanation = await screen.findByRole('tooltip')
    expect(explanation).toHaveTextContent('They stay until you delete them, even when this plugin is turned off.')
    expect(explanation).toHaveTextContent("Cherry Studio backups don't contain the transcripts")
  })

  it('lists what is kept, and opens one in place of the list', async () => {
    kept = [HEAD, { ...HEAD, sessionId: SECOND, startedAt: STARTED_AT - 86_400_000, directions: [ZH_EN] } as never]
    const user = openPage()
    expect(await screen.findByText('Dec 31, 2026, 9:05 AM')).toBeInTheDocument()
    expect(await rows()).toEqual([
      'Dec 31, 2026, 9:05 AM01:20 · English ⇄ Chinese · 3 sentences',
      'Dec 30, 2026, 9:05 AM01:20 · Chinese → English · 3 sentences'
    ])

    await user.click(await button(/^Dec 30/))
    const view = await screen.findByRole('region', { name: /Dec 30/ })
    expect(await within(view).findByText('很好。')).toBeInTheDocument()
    expect(requestsTo('ai.interpretation.transcript.read')).toEqual([{ sessionId: SECOND }])
    expect(within(view).getByText('01:20 · Chinese → English · 3 sentences')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Kept transcripts' })).toBeNull()
    expect(screen.getByRole('heading', { name: /Dec 30/ })).toHaveFocus()

    await user.click(await button('Back'))
    expect(await rows()).toHaveLength(2)
    expect(await button(/^Dec 30/)).toHaveFocus()
  })

  it('adds a gap to an open transcript that only became known after the end', async () => {
    kept = [HEAD]
    const user = openPage()
    await user.click(await button(/^Dec 31/))
    expect(await screen.findAllByText(/have no captions/)).toHaveLength(1)
    const late = { fromMs: 78_000, toMs: 80_000, reason: 'audio-lost' }
    captionIpc.answer('ai.interpretation.transcript.read', () => ({ ...texts(SESSION), gaps: [GAP, late] }))
    kept = [{ ...HEAD, gapCount: 2 }]
    await act(async () => changed())
    expect(await screen.findAllByText(/have no captions/)).toHaveLength(2)
  })

  it('shows a gap as an ordinary one when only a later version knows its reason', async () => {
    kept = [HEAD]
    const gap = { ...GAP, reason: 'from-a-later-version' }
    captionIpc.answer('ai.interpretation.transcript.read', () => ({ ...texts(SESSION), gaps: [gap] }))
    const user = openPage()
    await user.click(await button(/^Dec 31/))
    expect(await screen.findByText('12 s have no captions.')).toBeInTheDocument()
    expect(screen.getByText('很好。')).toBeInTheDocument()
  })

  it('leaves an open transcript once it is deleted, here or elsewhere', async () => {
    kept = [HEAD, { ...HEAD, sessionId: SECOND }]
    const user = openPage()
    const [first] = await screen.findAllByRole('button', { name: /^Dec 31/ })
    await user.click(first)
    await screen.findByText('很好。')
    await user.click(await button('Delete'))
    await answer('Delete this transcript?', 'Delete')
    expect(requestsTo('ai.interpretation.transcript.delete')).toEqual([{ sessionId: SESSION }])
    expect(await rows()).toHaveLength(1)

    await user.click(await button(/^Dec 31/))
    await screen.findByText('很好。')
    kept = []
    await act(async () => changed())
    expect(await rows()).toEqual([])
    expect(screen.queryByText('很好。')).toBeNull()
  })

  it('deletes one from the list, or all of them', async () => {
    kept = [HEAD, { ...HEAD, sessionId: SECOND, startedAt: STARTED_AT - 86_400_000 }] as never
    const user = openPage()
    await user.click(await button(/^Delete: Dec 30/))
    await answer('Delete this transcript?', 'Delete')
    expect(requestsTo('ai.interpretation.transcript.delete')).toEqual([{ sessionId: SECOND }])
    expect(await rows()).toHaveLength(1)

    await user.click(await button('Delete all'))
    await answer('Delete all transcripts?', 'Delete')
    expect(requestsTo('ai.interpretation.transcript.delete_all')).toHaveLength(1)
    expect(await rows()).toEqual([])
    expect(screen.queryByRole('button', { name: 'Delete all' })).toBeNull()
  })

  it('shows one that cannot be read beside the others, and can delete it', async () => {
    kept = [HEAD, { sessionId: BROKEN, unreadable: true }]
    const user = openPage()
    expect(await rows()).toEqual([
      expect.stringContaining('Dec 31'),
      'Unreadable transcriptIt is damaged or comes from a newer version of Cherry Studio.'
    ])
    expect(screen.queryByRole('button', { name: /^Unreadable/ })).toBeNull()
    await user.click(await button('Delete: Unreadable transcript'))
    await answer('Delete this transcript?', 'Delete')
    expect(requestsTo('ai.interpretation.transcript.delete')).toEqual([{ sessionId: BROKEN }])
  })

  it('counts what is kept on the first page, unless a session is running', async () => {
    kept = [HEAD, { ...HEAD, sessionId: SECOND }]
    lastSession()
    openAt(PAGE)
    const row = await button('Transcript')
    await waitFor(() => expect(row).toHaveAccessibleDescription('2 kept'))
    await act(async () =>
      captionIpc.emit('ai.interpretation.session_event', {
        type: 'state',
        sequence: ++sequence,
        state: stateOf('starting'),
        clock: { elapsedMs: 0, running: true }
      })
    )
    await act(async () =>
      captionIpc.emit('ai.interpretation.session_event', {
        type: 'segment',
        sequence: ++sequence,
        segment: SEGMENTS[0]
      })
    )
    expect(row).toHaveAccessibleDescription('In progress · 1 sentence')

    await session('stopped')
    kept = []
    await act(async () => changed())
    expect(row).toHaveAccessibleDescription('1 sentence')
  })

  it('says so when an opened transcript turns out to be damaged', async () => {
    kept = [HEAD]
    captionIpc.answer('ai.interpretation.transcript.read', () => {
      throw new IpcError(transcriptErrorCodes.transcript_unreadable, 'unreadable')
    })
    const user = openPage()
    await user.click(await button(/^Dec 31/))
    expect(await screen.findByText(/^It is damaged/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Export' })).toBeNull()
    expect(await button('Delete')).toBeEnabled()
  })

  it('says when the list cannot be shown, and still has the last session', async () => {
    lastSession()
    captionIpc.answer('ai.interpretation.transcript.list', () => {
      throw new Error('EACCES')
    })
    openPage()
    expect(await screen.findByRole('alert')).toHaveTextContent("The kept transcripts can't be shown right now.")
    expect(await screen.findByText('很好。')).toBeInTheDocument()
  })

  it('has the last session in the list only, unless someone has followed it here', async () => {
    kept = [HEAD]
    lastSession()
    openPage()
    expect(await rows()).toHaveLength(1)
    expect(screen.queryByRole('region', { name: 'Last session' })).toBeNull()

    cleanup()
    kept = []
    captionIpc.answer('ai.interpretation.session.get_snapshot', () => snapshot('running', { segments: SEGMENTS }))
    openPage()
    expect(await screen.findByText('很好。')).toBeInTheDocument()
    await session('stopped')
    kept = [HEAD]
    await act(async () => changed())
    expect(await rows()).toHaveLength(1)
    expect(within(screen.getByRole('region', { name: 'Last session' })).getByText('很好。')).toBeInTheDocument()
  })

  const saveFailed = () => {
    storedPreferences.values = { 'feature.interpretation.transcript.keep': 'on' }
    lastSession()
    MockUseCacheUtils.setSharedCacheValue('interpretation.transcript.result', {
      sessionId: SESSION,
      problem: 'disk-full'
    })
  }

  it.each([
    ['an earlier save', { ...HEAD, segmentCount: 1, gapCount: 0 }],
    ['a folder that cannot be read', { sessionId: SESSION, unreadable: true }]
  ] as const)('shows the whole text while the disk has only %s', async (_left, item) => {
    const other = { ...HEAD, sessionId: SECOND, startedAt: STARTED_AT - 86_400_000 }
    kept = [item, other]
    saveFailed()
    const user = openPage()
    const last = within(await screen.findByRole('region', { name: 'Last session' }))
    expect(last.getByText('很好。')).toBeInTheDocument()
    expect(last.getByRole('alert')).toHaveTextContent('because the disk is full')
    expect(last.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(await rows()).toEqual([expect.stringContaining('Dec 30')])

    // Another answer does not complete what is on the disk.
    await user.click(screen.getByRole('switch', { name: 'Keep transcripts on this computer' }))
    expect(last.getByText('很好。')).toBeInTheDocument()
    expect(await rows()).toHaveLength(1)
  })

  it('says why the last session is not kept, and tries again', async () => {
    saveFailed()
    captionIpc.answer('ai.interpretation.transcript.retry', () => {
      MockUseCacheUtils.setSharedCacheValue('interpretation.transcript.result', { sessionId: SESSION })
      kept = [HEAD]
      changed()
    })
    const user = openPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('because the disk is full')
    await user.click(await button('Retry'))
    expect(await rows()).toHaveLength(1)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  describe('export', () => {
    /** What the dialog saves, or nothing when it is closed without a place. */
    const saveDialog = (place: 'chosen' | 'none' = 'chosen') => {
      const file = { chunks: [] as Uint8Array[], text: '' }
      captionIpc.answer('file.save_stream.open', () => (place === 'chosen' ? { streamId: 'stream' } : null))
      captionIpc.answer('file.save_stream.write', (input) => {
        file.chunks.push((input as { chunk: Uint8Array }).chunk)
      })
      captionIpc.answer('file.save_stream.finish', () => {
        const decoder = new TextDecoder()
        file.text = file.chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join('')
        return '/saved'
      })
      return file
    }
    const exportAs = async (format: string, content?: string) => {
      const user = userEvent.setup()
      await user.click(await button('Export'))
      if (content) await user.click(await screen.findByRole('menuitemradio', { name: content }))
      await user.click(await screen.findByRole('menuitem', { name: format }))
    }

    it.each([
      {
        format: 'Subtitles (SRT)',
        name: 'Interpretation 2026-12-31 09-05.srt',
        begins: '1\n00:00:02,000 --> 00:00:06,000\nSpeaker 1: The lockers run all night.\n借阅柜整晚都开着。\n\n2\n'
      },
      {
        format: 'Markdown',
        name: 'Interpretation 2026-12-31 09-05.md',
        begins: '# Interpretation 2026-12-31 09:05\n\n**00:02 · Speaker 1**\n\nThe lockers run all night.\n\n'
      },
      {
        format: 'Plain text',
        name: 'Interpretation 2026-12-31 09-05.txt',
        begins: '00:02 Speaker 1\nThe lockers run all night.\n借阅柜整晚都开着。\n\n'
      }
    ])('saves a kept transcript as $format', async ({ format, name, begins }) => {
      kept = [HEAD]
      const file = saveDialog()
      const saved = vi.spyOn(toast, 'success')
      openPage()
      await userEvent.click(await button(/^Dec 31/))
      await exportAs(format)
      await waitFor(() => expect(saved).toHaveBeenCalledWith('Saved successfully'))
      expect(requestsTo('file.save_stream.open')).toEqual([{ name }])
      expect(file.text.startsWith(begins)).toBe(true)
    })

    it('saves a transcript that is longer than one request may be', async () => {
      const long = '好'.repeat(FILE_IPC_MAX_SAVE_CHUNK_BYTES / 2)
      captionIpc.answer('ai.interpretation.session.get_snapshot', () =>
        snapshot('stopped', { segments: [said('a', 2_000, 'Good.', long)] })
      )
      const file = saveDialog()
      const saved = vi.spyOn(toast, 'success')
      openPage()
      await exportAs('Plain text')
      await waitFor(() => expect(saved).toHaveBeenCalled())
      expect(file.text).toBe(`00:02\nGood.\n${long}`)
      expect(Math.max(...file.chunks.map(({ length }) => length))).toBeLessThanOrEqual(FILE_IPC_MAX_SAVE_CHUNK_BYTES)
    })

    it('has only the chosen language, also for a session that is not kept', async () => {
      lastSession()
      const file = saveDialog()
      openPage()
      await exportAs('Plain text', 'Translation only')
      await waitFor(() => expect(file.text).toContain('00:02 Speaker 1\n借阅柜整晚都开着。\n\n00:06 Speaker 1\n很好。'))
      expect(file.text).not.toContain('lockers')
    })

    it('saves nothing when the dialog is closed without a place', async () => {
      lastSession()
      const file = saveDialog('none')
      const told = [vi.spyOn(toast, 'success'), vi.spyOn(toast, 'error')]
      openPage()
      await exportAs('Plain text')
      await waitFor(() => expect(requestsTo('file.save_stream.open')).toHaveLength(1))
      expect(file.chunks).toEqual([])
      for (const toasted of told) expect(toasted).not.toHaveBeenCalled()
    })

    it('says when it failed', async () => {
      lastSession()
      saveDialog()
      captionIpc.answer('file.save_stream.write', () => {
        throw new Error('ENOSPC')
      })
      const failed = vi.spyOn(toast, 'error')
      openPage()
      await exportAs('Markdown')
      await waitFor(() => expect(failed).toHaveBeenCalledWith('The transcript could not be exported'))
      // Otherwise half a file would stay beside the place that was chosen.
      expect(requestsTo('file.save_stream.abort')).toEqual([{ streamId: 'stream' }])
    })

    it('writes a note only on request, beside one that has the same name', async () => {
      const write = vi.fn()
      vi.stubGlobal('api', {
        preference: storedPreferences.api,
        file: { checkFileName: async (_: string, name: string) => ({ safeName: `${name} (1)` }), write }
      })
      captionIpc.answer('app.get_info', () => ({ notesPath: '/notes' }))
      kept = [HEAD]
      openPage()
      await userEvent.click(await button(/^Dec 31/))
      await screen.findByText('很好。')
      expect(write).not.toHaveBeenCalled()

      await userEvent.click(await button('Export'))
      await userEvent.keyboard('{End}')
      expect(await screen.findByRole('menuitem', { name: 'Save to Notes' })).toHaveFocus()
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Notes may be synchronized or backed up.')
      await userEvent.keyboard('{Enter}')
      await waitFor(() => expect(write).toHaveBeenCalledOnce())
      expect(write).toHaveBeenCalledWith(
        '/notes/Interpretation 2026-12-31 09-05 (1).md',
        expect.stringContaining('# Interpretation 2026-12-31 09:05\n\n**00:02 · Speaker 1**')
      )
    })
  })

  it('grows with the running session and starts anew with the next one', async () => {
    captionIpc.answer('ai.interpretation.session.get_snapshot', () => snapshot('running'))
    openAt(TRANSCRIPT)
    expect(await screen.findByRole('region', { name: 'In progress' })).toHaveTextContent('Listening.')
    expect(screen.queryByRole('button', { name: 'Copy' })).not.toBeInTheDocument()

    const say = (revision: number, final: boolean) =>
      act(async () =>
        captionIpc.emit('ai.interpretation.session_event', {
          type: 'segment',
          sequence: ++sequence,
          segment: segment('a', revision, 'The lockers run', { final })
        })
      )
    // A sentence is listed once it is finished.
    await say(1, false)
    expect(screen.queryByText('The lockers run')).not.toBeInTheDocument()
    await say(2, true)
    expect(await screen.findByText('The lockers run')).toBeInTheDocument()
    expect(screen.getByText('1 sentence')).toBeInTheDocument()
    expect(await button('Copy')).toBeInTheDocument()
    for (const name of ['Export', 'Delete']) expect(screen.queryByRole('button', { name })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Minutes' })).toBeNull()

    await session('starting')
    expect(screen.queryByText('The lockers run')).not.toBeInTheDocument()
  })
})

describe('general', () => {
  it('shows the shortcuts and leads to where each is set', async () => {
    storedPreferences.values = { 'shortcut.interpretation.toggle': { binding: ['Alt', 'L'], enabled: true } }
    openAt(GENERAL)
    const panel = within(await screen.findByRole('region', { name: 'Shortcuts' }))
    expect(await panel.findByRole('img')).toHaveAccessibleName(/L$/)
    expect(panel.getByText('Not set')).toBeInTheDocument()
    await userEvent.click(panel.getByRole('button', { name: 'Pause or resume interpretation: Set shortcut' }))
    expect(requestsTo('navigation.open_route_in_main')).toEqual([
      { path: '/settings/shortcut?command=interpretation.pause' }
    ])
  })
})
