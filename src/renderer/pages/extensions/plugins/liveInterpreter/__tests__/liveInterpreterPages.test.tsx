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
import { type CaptionPlace, LIVE_INTERPRETER_PLUGIN_ID } from '@shared/ai/interpretation'
import { HY_MT3_BUNDLE_ID } from '@shared/ai/localTranslation'
import { FUNASR_BUNDLE_ID, FUNASR_MODEL_ID, X_ASR_BUNDLE_ID, X_ASR_MODEL_ID } from '@shared/ai/localVoice'
import type { Model } from '@shared/data/types/model'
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
    models: [] as Model[],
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
    return { data: path === '/providers' ? list : path === '/models' ? providers.models : [], refetch: vi.fn() }
  },
  useDataChange: vi.fn(),
  useWriteCache: () => vi.fn(),
  useInvalidateCache: () => vi.fn()
}))
vi.mock('@renderer/components/DefaultModelSelector', () => ({
  DefaultModelSelector: ({
    model,
    filter,
    onSelect
  }: {
    model?: Model
    filter: (model: Model) => boolean
    onSelect: (model: Model | undefined) => void
  }) => (
    <select
      aria-label="Translation model"
      value={model?.id ?? ''}
      onChange={(event) => onSelect(providers.models.find(({ id }) => id === event.currentTarget.value))}>
      <option value="">Select a model</option>
      {providers.models.filter(filter).map(({ id, name }) => (
        <option key={id} value={id}>
          {name}
        </option>
      ))}
    </select>
  )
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
let microphone: { permission: string; capture: string }
let devices: object[]
let sequence = 1

const button = (name: string | RegExp) => screen.findByRole('button', { name })
const openSelector = async (name: string) => {
  const trigger = await screen.findByRole('combobox', { name })
  trigger.focus()
  await userEvent.keyboard('{Enter}')
  return trigger
}
const choose = async (selector: string, option: string) => {
  await openSelector(selector)
  await userEvent.click(await screen.findByRole('option', { name: option }))
}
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
  providers.models = []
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

  it('starts a real local engine from an older scripted choice after reopening settings', async () => {
    engines = [LOCAL, { ...LOCAL, id: 'scripted-local', name: 'Demo', demo: 'conversation' }]
    storedPreferences.values = { 'feature.interpretation.engine': 'scripted-local' }
    openAt(PAGE)
    await button('Engine Example Local On this computer')
    captionIpc.answer('ai.interpretation.session.start', () => stateOf('running'))
    await userEvent.click(await button('Start'))
    expect(requestsTo('ai.interpretation.session.start')).toEqual([{ engineId: 'local', directions: [ZH_EN, EN_ZH] }])
    expect(read('feature.interpretation.engine')).toBe('scripted-local')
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
  it('offers real engines and saves the selected engine', async () => {
    engines = [LOCAL, CLOUD, { ...LOCAL, id: 'scripted-local', name: 'Demo', demo: 'conversation' }]
    openAt(RECOGNITION)
    const trigger = await openSelector('Engine')
    expect(screen.queryByRole('option', { name: /Demo/ })).toBeNull()
    await userEvent.click(await screen.findByRole('option', { name: 'Example' }))
    expect(trigger).toHaveTextContent('Example')
    expect(read('feature.interpretation.engine')).toBe('cloud')
    expect(screen.getByText('Audio is sent to Example Cloud')).toBeVisible()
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

  it('lets someone choose a cloud engine before its provider is configured', async () => {
    engines = [LOCAL, BEIJING, SINGAPORE]
    openAt(RECOGNITION)
    await choose('Engine', 'Example · example-intl')
    await userEvent.click(await button('Open provider settings'))
    expect(opened()).toEqual([{ path: '/settings/provider?id=example-intl' }])
    expect(read('feature.interpretation.engine')).toBe('singapore')
  })

  it('shows the fixed model of a combined cloud engine and no translation selector', async () => {
    engines = [LOCAL, { ...BEIJING, status: 'ready', realtimeModel: { id: 'qwen-realtime', role: 'combined' } }]
    storedPreferences.values = { 'feature.interpretation.engine': 'beijing' }
    openAt(RECOGNITION)
    expect(await screen.findByText('qwen-realtime')).toBeVisible()
    expect(screen.queryByRole('combobox', { name: 'Translation model' })).toBeNull()
    expect(await screen.findByText(/Using both directions costs about twice as much/)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Prices' })).toHaveAttribute('href', BEIJING.pricingUrl)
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

  describe('that leave the translation to another model', () => {
    const TRANSLATOR = { model: 'Example Writer', provider: 'Example Text', providerId: 'example-text', local: false }
    const ON_DEVICE = { model: 'Local Writer', provider: 'Ollama', providerId: 'ollama', local: true }
    const CLOUD_DISCLOSURE = 'Audio is sent to Example Cloud (Beijing), text to Example Text'
    const LOCAL_DISCLOSURE = 'Audio is sent to Example Cloud (Beijing), text stays on this computer'
    const MODEL_SETTINGS = [{ path: '/settings/model?focus=translate' }]
    const recogniser = (rest: object = {}) => ({
      ...BEIJING,
      id: 'recogniser',
      name: 'Example Ears',
      status: 'ready',
      realtimeModel: { id: 'qwen-asr', role: 'recognition' },
      ...rest
    })

    it.each([
      ['another service', {}, 'Audio is sent to Example Cloud (Beijing), text to Example Text', /charges depend/],
      [
        'the same service',
        { providerId: 'example-cn' },
        'Audio and text are sent to Example Cloud (Beijing)',
        /charges depend/
      ],
      [
        'this computer',
        { local: true },
        'Audio is sent to Example Cloud (Beijing), text stays on this computer',
        /Translation on this computer costs nothing/
      ]
    ])(
      'tells who receives the audio and the text and how translation is charged: %s',
      async (_case, translator, receivers, cost) => {
        engines = [LOCAL, recogniser({ translator: { ...TRANSLATOR, ...translator } })]
        storedPreferences.values = { 'feature.interpretation.engine': 'recogniser' }
        openAt(RECOGNITION)
        expect(await screen.findByText(receivers, { selector: 'p' })).toBeVisible()
        expect(await screen.findByText(cost)).toBeVisible()
        cleanup()

        openAt(PAGE)
        await button('Start')
        expect(screen.getByText(receivers, { selector: 'p' })).toBeVisible()
      }
    )

    it('name both services in the rows of the first page', async () => {
      engines = [LOCAL, recogniser({ translator: TRANSLATOR })]
      storedPreferences.values = { 'feature.interpretation.engine': 'recogniser' }
      openAt(PAGE)
      const both = 'Example Cloud (Beijing) + Example Text'
      expect(await button(`Engine Example Ears ${both}`)).toBeVisible()
      expect(await screen.findByText(`${both} · Chinese ⇄ English`)).toBeVisible()
    })

    it.each([
      [TRANSLATOR, ON_DEVICE, CLOUD_DISCLOSURE, LOCAL_DISCLOSURE],
      [ON_DEVICE, TRANSLATOR, LOCAL_DISCLOSURE, CLOUD_DISCLOSURE]
    ])(
      'keeps the disclosure for the session started with $provider until it ends',
      async (initial, next, before, after) => {
        const engine = recogniser({ translator: initial })
        engines = [LOCAL, engine]
        storedPreferences.values = {
          'feature.interpretation.engine': 'recogniser',
          'feature.translate.model_id': `${initial.providerId}::writer`
        }
        openAt(PAGE)
        const disclosure = (text: string) => screen.findByText(text, { selector: 'p' })
        expect(await disclosure(before)).toBeVisible()
        const clickStart = async () => userEvent.click(await button('Start'))
        await clickStart()
        expect(requestsTo('ai.interpretation.session.start')).toEqual([
          { engineId: 'recogniser', directions: [ZH_EN, EN_ZH] }
        ])
        await session('running', { engine })
        expect(await button('Stop')).toBeEnabled()

        engines = [LOCAL, recogniser({ translator: next })]
        await act(async () => preferenceService.set('feature.translate.model_id', `${next.providerId}::writer`))
        const nextReceiver = next.local ? 'Example Cloud (Beijing)' : 'Example Cloud (Beijing) + Example Text'
        expect(await button(`Engine Example Ears ${nextReceiver}`)).toBeVisible()
        expect(await disclosure(before)).toBeVisible()
        expect(screen.queryByText(after, { selector: 'p' })).toBeNull()

        for (const phase of ['paused', 'reconnecting'] as const) {
          await session(phase, { engine, ...(phase === 'paused' && { reason: 'user' }) })
          expect(await disclosure(before)).toBeVisible()
        }
        await session('stopped', { engine })
        expect(await disclosure(after)).toBeVisible()
        await clickStart()
        expect(requestsTo('ai.interpretation.session.start')).toHaveLength(2)
        await session('running', { engine: recogniser({ translator: next }) })
        expect(await disclosure(after)).toBeVisible()
      }
    )

    it('holds back a local-text claim until a snapshot identifies the active session or confirms there is none', async () => {
      engines = [LOCAL, recogniser({ translator: ON_DEVICE })]
      storedPreferences.values = { 'feature.interpretation.engine': 'recogniser' }
      const waiting = Promise.withResolvers<ReturnType<typeof snapshot>>()
      captionIpc.answer('ai.interpretation.session.get_snapshot', () => waiting.promise)
      openAt(PAGE)
      expect(await button('Engine Example Ears Example Cloud (Beijing)')).toBeVisible()
      expect(screen.queryByText(LOCAL_DISCLOSURE, { selector: 'p' })).toBeNull()
      expect(await button('Start')).toBeDisabled()

      // The older event/snapshot shape gives an audio receiver without a separate translator.
      waiting.resolve(snapshot('running', { state: { engine: recogniser() } }))
      expect(await button('Stop')).toBeEnabled()
      expect(await screen.findByText('Audio is sent to Example Cloud (Beijing)', { selector: 'p' })).toBeVisible()
      expect(screen.queryByText(LOCAL_DISCLOSURE, { selector: 'p' })).toBeNull()
    })

    it('won’t start with stale recipient information and can retry a failed refresh', async () => {
      engines = [LOCAL, recogniser({ translator: ON_DEVICE })]
      storedPreferences.values = { 'feature.interpretation.engine': 'recogniser' }
      openAt(PAGE)
      expect(await screen.findByText(LOCAL_DISCLOSURE, { selector: 'p' })).toBeVisible()

      const waiting = Promise.withResolvers<typeof engines>()
      const refresh = vi.fn(async () => engines).mockReturnValueOnce(waiting.promise)
      captionIpc.answer('ai.interpretation.engine.list', refresh)
      await act(async () => preferenceService.set('feature.translate.model_id', 'example-text::writer'))
      await waitFor(() => expect(refresh).toHaveBeenCalled())
      expect(screen.queryByText(LOCAL_DISCLOSURE, { selector: 'p' })).toBeNull()
      await act(async () => {
        waiting.reject(new Error('Could not read engine settings'))
      })
      expect(screen.queryByText(LOCAL_DISCLOSURE, { selector: 'p' })).toBeNull()
      const start = await button('Start')
      expect(start).toBeDisabled()
      await userEvent.click(start)
      expect(requestsTo('ai.interpretation.session.start')).toHaveLength(0)

      engines = [LOCAL, recogniser({ translator: TRANSLATOR })]
      await userEvent.click(await button('Retry'))
      expect(await screen.findByText(CLOUD_DISCLOSURE, { selector: 'p' })).toBeVisible()
      expect(start).toBeEnabled()
      await userEvent.click(start)
      expect(requestsTo('ai.interpretation.session.start')).toHaveLength(1)
    })

    it('uses saved and enabled text models and writes the global translation selection', async () => {
      const writer = {
        id: 'example-text::writer',
        providerId: 'example-text',
        name: 'Example Writer',
        isEnabled: true,
        capabilities: [],
        supportsStreaming: true,
        isHidden: false
      } satisfies Model
      providers.models = [
        writer,
        { ...writer, id: 'example-text::qwen-mt-plus', name: 'Qwen MT' },
        { ...writer, id: 'example-text::disabled', name: 'Disabled', isEnabled: false }
      ]
      providers.list = [{ id: 'example-text', name: 'Example Text', isEnabled: true }]
      engines = [LOCAL, recogniser({ status: 'needs-key' })]
      storedPreferences.values = {
        'feature.interpretation.engine': 'recogniser',
        'chat.default_model_id': writer.id
      }
      openAt(RECOGNITION)
      expect(await screen.findByText('qwen-asr')).toBeVisible()
      expect(screen.getByText('App default translation model')).toBeVisible()
      const model = await screen.findByRole('combobox', { name: 'Translation model' })
      expect(model).toHaveValue('')
      expect(
        within(model)
          .getAllByRole('option')
          .map((option) => option.textContent)
      ).toEqual(['Select a model', 'Example Writer'])
      await userEvent.selectOptions(model, writer.id)
      expect(read('feature.translate.model_id')).toBe(writer.id)
      await userEvent.click(await button('Choose translation model'))
      expect(opened()).toEqual(MODEL_SETTINGS)
    })

    it('opens existing model settings when no compatible saved translation exists', async () => {
      engines = [LOCAL, recogniser({ status: 'needs-translation-model' })]
      storedPreferences.values = { 'feature.interpretation.engine': 'recogniser' }
      openAt(RECOGNITION)
      expect(await screen.findByText('qwen-asr')).toBeVisible()
      expect(screen.queryByRole('combobox', { name: 'Translation model' })).toBeNull()
      await userEvent.click(await button('Choose translation model'))
      expect(opened()).toEqual(MODEL_SETTINGS)
    })

    it('cannot start without a translation model, and lead to it', async () => {
      engines = [LOCAL, recogniser({ status: 'needs-translation-model' })]
      storedPreferences.values = { 'feature.interpretation.engine': 'recogniser' }
      openAt(PAGE)
      expect(await screen.findByRole('alert')).toHaveTextContent('Choose a translation model')
      expect(await button('Start')).toBeDisabled()
      await userEvent.click(await button('Choose translation model'))
      expect(opened()).toEqual(MODEL_SETTINGS)
    })

    it.each([
      ['example-text', 'Open provider settings', [{ path: '/settings/provider?id=example-text' }]],
      ['cherryai', 'Choose translation model', MODEL_SETTINGS]
    ])('offers an applicable recovery when translation from %s is refused', async (translatorId, action, settings) => {
      openAt(PAGE)
      await button('Start')
      const { id, name, kind, service, providerId } = recogniser()
      const engine = { id, name, kind, service, providerId, translator: { ...TRANSLATOR, providerId: translatorId } }
      await session('failed', { reason: 'translation_unavailable', engine })
      expect(await screen.findByRole('alert')).toHaveTextContent('Nothing could be translated for a minute')
      expect(screen.queryByRole('button', { name: /^(Open provider settings|Choose translation model)$/ })).toBeNull()

      await session('failed', { reason: 'translation_refused', engine })
      await userEvent.click(await button(action))
      expect(opened()).toEqual(settings)
    })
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
  beforeEach(async () => {
    engines = [{ ...LOCAL, status: 'needs-download' }]
    models = [HEARS, TRANSLATES]
    storedPreferences.values = {
      'feature.interpretation.local.recognition_model': HEARS.modelId,
      'feature.interpretation.local.translation_model': TRANSLATES.modelId
    }
    await modelStatus(MISSING, MISSING)
  })

  it('opens the global local-model page and reflects an installation without rewriting IDs', async () => {
    openAt(RECOGNITION)
    await userEvent.click(await button('Manage local models'))
    expect(requestsTo('navigation.open_route_in_main')).toEqual([{ path: '/settings/local-models' }])
    expect(screen.queryByRole('combobox', { name: 'Recognition' })).toBeNull()

    engines = [LOCAL]
    await modelStatus(READY, READY)
    expect(await screen.findByRole('combobox', { name: 'Recognition' })).toHaveTextContent('Example Hears')
    expect(screen.getByRole('combobox', { name: 'Translation' })).toHaveTextContent('Example Translates')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(read('feature.interpretation.local.recognition_model')).toBe(HEARS.modelId)
    expect(requestsTo('local_model.download')).toHaveLength(0)
  })

  it('offers only installed and compatible choices and saves the selected reference', async () => {
    engines = [{ ...LOCAL, status: 'unsupported' }]
    models = [HEARS, { ...HEARS, modelId: 'slow', name: 'Example Slow', unusable: ['segment-only'] }, TRANSLATES]
    storedPreferences.values['feature.interpretation.local.recognition_model'] = 'old-id'
    await modelStatus(READY, READY)
    openAt(RECOGNITION)
    await openSelector('Recognition')
    expect(screen.queryByRole('option', { name: 'Example Slow' })).toBeNull()
    await userEvent.click(await screen.findByRole('option', { name: 'Example Hears' }))
    expect(read('feature.interpretation.local.recognition_model')).toBe(HEARS.modelId)
  })

  it('offers installed replacements on a cold start with an incompatible saved recognizer', async () => {
    engines = [{ ...LOCAL, status: 'unsupported' }]
    models = [
      { ...HEARS, selected: false, name: 'X-ASR', modelId: X_ASR_MODEL_ID, bundleId: X_ASR_BUNDLE_ID },
      {
        ...HEARS,
        name: 'FunASR Nano',
        modelId: FUNASR_MODEL_ID,
        bundleId: FUNASR_BUNDLE_ID,
        unusable: ['segment-only']
      },
      { ...TRANSLATES, name: 'Hy-MT3', modelId: HY_MT3_BUNDLE_ID, bundleId: HY_MT3_BUNDLE_ID }
    ]
    storedPreferences.values['feature.interpretation.local.recognition_model'] = FUNASR_MODEL_ID
    storedPreferences.values['feature.interpretation.local.translation_model'] = HY_MT3_BUNDLE_ID
    const cached: Record<string, typeof READY> = {}
    MockUseCacheUtils.setSharedCacheValue('local_model.statuses', {})
    captionIpc.answer('local_model.get_status', (input) => {
      const { id } = input as { id: string }
      cached[id] = READY
      MockUseCacheUtils.setSharedCacheValue('local_model.statuses', { ...cached } as never)
      return READY
    })

    openAt(RECOGNITION)
    expect(await screen.findByRole('combobox', { name: 'Translation' })).toHaveTextContent('Hy-MT3')
    expect(read('feature.interpretation.local.recognition_model')).toBe(FUNASR_MODEL_ID)
    await openSelector('Recognition')
    expect(screen.queryByRole('option', { name: 'FunASR Nano' })).toBeNull()
    await userEvent.click(await screen.findByRole('option', { name: 'X-ASR' }))
    expect(read('feature.interpretation.local.recognition_model')).toBe(X_ASR_MODEL_ID)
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
  const said = (id: string, startMs: number, source: string, translation: string, speaker?: object) =>
    segment(id, 1, source, {
      startMs,
      final: true,
      translation: { lang: 'zh', settled: translation, tentative: '' },
      ...(speaker && { speaker: speaker as never })
    })
  const SEGMENTS = [
    said('a', 2_000, 'The lockers run all night.', '借阅柜整晚都开着。', { id: 'one' }),
    said('b', 6_000, 'Good.', '很好。', { id: 'one' }),
    // The session ended before this one was finished.
    {
      ...said('c', 75_000, '', '谁付钱？', { id: 'two', name: 'Mira' }),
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
