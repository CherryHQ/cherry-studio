import {
  type AnyRoute,
  createMemoryHistory,
  createRootRoute,
  createRouter,
  Outlet,
  RouterProvider
} from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { Type } from 'lucide-react'
import { type ReactElement, useEffect, useEffectEvent, useState } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryUi from '@cherrystudio/ui'
import { CherryPluginUiHostProvider } from '@renderer/components/plugins/CherryPluginUiHostProvider'
import { usePluginTranslation } from '@renderer/hooks/plugins/pluginScope'
import { OPEN_MAIN_ROUTE_EVENT, type OpenMainRouteEvent } from '@renderer/services/mainWindowNavigation'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { defineUiPlugin, type PluginTopicValuesProps } from '@renderer/utils/pluginUi'

import { Route as LayoutRoute } from '../../../../routes/app/marketplace'
import { Route as PluginRoute } from '../../../../routes/app/marketplace/plugins.$pluginId'
import { Route as TopicRoute } from '../../../../routes/app/marketplace/plugins.$pluginId.$topicId'

const { request, listeners } = vi.hoisted(() => ({
  request: vi.fn(),
  listeners: new Map<string, Set<(payload: unknown) => void>>()
}))

vi.mock('@cherrystudio/ui', async () => vi.importActual<typeof CherryUi>('@cherrystudio/ui'))
vi.mock('@renderer/ipc', () => ({
  ipcApi: { request, on: () => () => undefined },
  useIpcOn: (event: string, listener: (payload: unknown) => void) => {
    const onEvent = useEffectEvent(listener)
    useEffect(() => {
      const bucket = listeners.get(event) ?? new Set()
      listeners.set(event, bucket.add(onEvent))
      return () => void bucket.delete(onEvent)
    }, [event])
  }
}))
vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useMutation: () => ({ trigger: vi.fn() }),
  useQuery: () => ({ data: [], refetch: vi.fn() }),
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

const pluginId = 'example.reader'
const page = `/app/marketplace/plugins/${pluginId}`
// The registry rewrites the labels it receives, so every read builds a new declaration.
const withTopics = () => ({
  setup: { titleKey: 'Status', recheckKey: 'Check again' },
  settings: {
    titleKey: 'Reader',
    topics: [
      { id: 'text', titleKey: 'Text', icon: 'type' },
      { id: 'voice', titleKey: 'Voice', icon: 'volume-2' }
    ],
    schema: [
      { key: 'language', type: 'string', labelKey: 'Language', defaultValue: 'English' },
      { key: 'translate', topic: 'text', type: 'boolean', labelKey: 'Show translations', defaultValue: false },
      { key: 'speed', topic: 'voice', type: 'number', labelKey: 'Speed', defaultValue: 1 }
    ]
  }
})
const withoutTopics = () => ({
  settings: {
    titleKey: 'Reader',
    schema: [{ key: 'language', type: 'string', labelKey: 'Language', defaultValue: 'English' }]
  }
})

let state: { installState: string; runtimeState: string; generation: number; revision: number }
let declaration: () => object | undefined
let local: boolean
let builtin: boolean
let official: object
let values: Record<string, unknown>
let readTopics: () => Promise<Record<string, { label?: string; attention?: string }>>

const summary = () => ({ id: pluginId, version: '1.2.0', ...state })
/** Main broadcasts an event to the window. */
const emit = (event: string, payload: unknown) =>
  act(async () => {
    for (const listener of listeners.get(event) ?? []) listener(payload)
  })

/** Main reports a new state. The registry and the open page both follow it. */
function report(next: Partial<typeof state> = {}) {
  state = { ...state, ...next, revision: state.revision + 1 }
  return emit('plugin.state_changed', summary())
}

function openAt(...addresses: string[]) {
  const root = createRootRoute({ component: Outlet })
  const attach = (route: unknown, path: string, parent: () => AnyRoute) =>
    (route as AnyRoute).update({ id: path, path, getParentRoute: parent } as never)
  const layout = attach(LayoutRoute, '/app/marketplace', () => root)
  const plugin = attach(PluginRoute, '/plugins/$pluginId', () => layout)
  const topic = attach(TopicRoute, '/$topicId', () => plugin)
  const router = createRouter({
    routeTree: root.addChildren([layout.addChildren([plugin.addChildren([topic])])]),
    history: createMemoryHistory({ initialEntries: addresses })
  })
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <CherryPluginUiHostProvider>
        <RouterProvider router={router as never} />
      </CherryPluginUiHostProvider>
    </SWRConfig>
  )
  return { router, address: () => router.state.location.pathname }
}

const heading = (name: string) => screen.findByRole('heading', { level: 1, name })
const menu = () => within(screen.getByRole('complementary'))

beforeEach(async () => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
  await i18n.changeLanguage('en-US')
  state = { installState: 'installed-enabled', runtimeState: 'active', generation: 1, revision: 1 }
  declaration = withTopics
  local = false
  builtin = false
  official = { digest: 'a'.repeat(128), hostAccess: ['agent.list', 'workspace.list'], denied: [] }
  values = {}
  readTopics = async () => ({
    text: { label: values.translate ? 'With translations' : 'Original only' },
    voice: { label: 'No voice', attention: 'Download a voice first' }
  })
  request.mockImplementation(async (route: string, input: { key: string; value: unknown }) => {
    const item = () => ({
      ...summary(),
      builtin,
      source: builtin ? 'builtin' : 'remote',
      display: { displayName: 'Reader', developerName: 'Example', license: 'MIT' },
      skills: [],
      mcpServers: [],
      official: local || builtin ? undefined : official
    })
    switch (route) {
      case 'plugin.list':
        return [summary()]
      case 'plugin.catalog':
        return [item()]
      case 'plugin.get':
        return item()
      case 'plugin.ui_manifest': {
        const declared = declaration()
        return declared ? { kind: 'surfaces', pluginId, generation: state.generation, declaration: declared } : null
      }
      case 'plugin.settings.get':
        return { generation: state.generation, values: { ...values } }
      case 'plugin.settings.set':
        values[input.key] = input.value
        return undefined
      case 'plugin.surface.status':
        return { ready: true, label: 'Ready to read' }
      case 'plugin.surface.topics':
        return readTopics()
      default:
        return undefined
    }
  })
})
afterEach(() => {
  cleanup()
  listeners.clear()
  vi.clearAllMocks()
})

describe('the first page', () => {
  it("shows updates, the plugin's own content and its topics, and leaves permissions to their own page", async () => {
    await report()
    openAt(page)
    await heading('Reader')
    expect(screen.getByText('v1.2.0')).toBeVisible()
    expect(await screen.findByText('Official')).toBeVisible()
    expect(screen.getByRole('switch', { name: 'Reader' })).toBeChecked()

    const order = [
      screen.getByRole('button', { name: 'Check for updates' }),
      await screen.findByText('Ready to read'),
      screen.getByText('Language'),
      screen.getByRole('button', { name: 'Text' }),
      screen.getByRole('button', { name: 'Voice' }),
      screen.getByRole('button', { name: 'Permissions' })
    ]
    for (const [index, element] of order.slice(1).entries())
      expect(order[index].compareDocumentPosition(element)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(screen.getByRole('button', { name: 'Text' })).toHaveAccessibleDescription('Original only')
    expect(screen.getByRole('button', { name: 'Permissions' })).toHaveAccessibleDescription('All 2 allowed')

    expect(screen.queryByText('Show translations')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Requested host access/ })).toBeNull()
    expect(menu().getByRole('button', { name: /^Plugins/ })).toBeVisible()
  })

  it('says above its topics that an update is pending, and on the Permissions row what is denied', async () => {
    official = { ...official, denied: ['agent.list'], pending: { version: '1.3.0', timing: 'busy' } }
    const user = userEvent.setup()
    await report()
    openAt(page)
    const pending = await screen.findByText(/Update pending.*1\.3\.0/)
    const permissions = await screen.findByRole('button', { name: 'Permissions' })
    expect(pending.compareDocumentPosition(permissions)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(permissions).toHaveAccessibleDescription('1 not allowed')

    await user.click(permissions)
    await heading('Permissions')
    expect(screen.queryByText(/Update pending/)).toBeNull()
  })

  it('offers no update check for a plugin that updates with Cherry Studio', async () => {
    builtin = true
    await report()
    openAt(page)
    await screen.findByRole('button', { name: 'Permissions' })
    expect(screen.getByText('Built-in')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull()
  })

  it('explains by hover, focus and click why a topic needs attention, without opening it', async () => {
    const user = userEvent.setup()
    await report()
    const { address } = openAt(page)
    const warning = await screen.findByRole('button', { name: 'Download a voice first' })
    const reason = () => screen.queryByRole('tooltip')

    await user.hover(warning)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Download a voice first')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(reason()).toBeNull())
    await user.unhover(warning)

    screen.getByRole('button', { name: 'Voice' }).focus()
    await user.tab()
    expect(warning).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toBeInTheDocument()
    await user.keyboard('{Enter}')
    expect(warning).toHaveAccessibleDescription('Download a voice first')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(reason()).toBeNull())

    // A tap has no hover, so only the click can open the reason.
    await user.pointer({ keys: '[TouchA]', target: warning })
    expect(await screen.findByRole('tooltip')).toBeInTheDocument()
    expect(address()).toBe(page)
  })

  it('keeps the topics usable when their values cannot be read', async () => {
    readTopics = async () => {
      throw new Error('offline')
    }
    await report()
    openAt(page)
    const row = await screen.findByRole('button', { name: 'Text' })
    await waitFor(() => expect(request).toHaveBeenCalledWith('plugin.surface.topics', expect.anything()))
    expect(row).not.toHaveAccessibleDescription()
    await userEvent.click(row)
    await heading('Text')
  })
})

describe('a change of account', () => {
  const row = () => screen.findByRole('button', { name: 'Text' })

  it.each(['open', 'closed'])('never shows the values of the previous account while settings are %s', async (shown) => {
    const { router } = openAt(page)
    await waitFor(async () => expect(await row()).toHaveAccessibleDescription('Original only'))
    if (shown === 'closed') {
      await act(() => router.navigate({ to: '/app/marketplace' }))
      expect(screen.queryByRole('button', { name: 'Text' })).toBeNull()
    }

    const next = Promise.withResolvers<Record<string, { label: string }>>()
    readTopics = () => next.promise
    await emit('plugin.surface.reset', { pluginId, generation: 1 })
    if (shown === 'closed') act(() => router.history.back())
    expect(await row()).not.toHaveAccessibleDescription()
    next.resolve({ text: { label: 'Second account' } })
    await waitFor(async () => expect(await row()).toHaveAccessibleDescription('Second account'))
  })
})

describe('a topic page', () => {
  it('shows only its own settings beside the topic list, and goes back', async () => {
    const user = userEvent.setup()
    await report()
    const { address, router } = openAt(page)
    await user.click(await screen.findByRole('button', { name: 'Text' }))

    await waitFor(async () => expect(await heading('Text')).toHaveFocus())
    expect(address()).toBe(`${page}/text`)
    expect(screen.getByText('Show translations')).toBeVisible()
    for (const other of ['Language', 'Speed', 'Ready to read']) expect(screen.queryByText(other)).toBeNull()
    expect(menu().getByRole('button', { name: 'Text' })).toHaveAttribute('aria-current', 'page')
    expect(menu().getByRole('button', { name: 'Voice' })).not.toHaveAttribute('aria-current')
    expect(menu().getByRole('button', { name: 'Download a voice first' })).toBeVisible()
    expect(menu().queryByRole('button', { name: /^Plugins/ })).toBeNull()

    await user.click(menu().getByRole('button', { name: 'Voice' }))
    await heading('Voice')
    expect(screen.getByText('Speed')).toBeVisible()
    expect(screen.queryByText('Show translations')).toBeNull()

    act(() => router.history.back())
    await heading('Text')
    await user.click(menu().getByRole('button', { name: 'Back to Reader' }))
    await heading('Reader')
    expect(address()).toBe(page)
  })

  it('reads the values again after a setting is saved or the plugin reports a change', async () => {
    let attention: string | undefined = 'Turn on translations'
    readTopics = async () => ({ text: { attention: values.translate ? undefined : attention } })
    const user = userEvent.setup()
    await report()
    openAt(`${page}/text`)
    const warning = () => menu().queryByRole('button', { name: attention })
    await waitFor(() => expect(warning()).toBeVisible())
    await user.click(screen.getByRole('switch'))
    await waitFor(() => expect(warning()).toBeNull())

    values = {}
    attention = 'The dictionary is missing'
    await emit('plugin.event', { pluginId, event: 'dictionary.changed' })
    await waitFor(() => expect(warning()).toBeVisible())
  })

  it('opens from its address once the plugin has started', async () => {
    state.runtimeState = 'activating'
    const { address } = openAt(`${page}/voice`)
    expect(await screen.findByText('Loading...')).toBeVisible()
    await waitFor(() => expect(request).toHaveBeenCalledWith('plugin.get', { pluginId }))
    expect(address()).toBe(`${page}/voice`)
    await report({ runtimeState: 'active' })
    await heading('Voice')
    expect(address()).toBe(`${page}/voice`)
  })

  it('stays at its address when the plugin reports its start before the first answers arrive', async () => {
    const answers = Promise.withResolvers<void>()
    const answer = request.getMockImplementation()!
    request.mockImplementation(async (route: string, input: unknown) => {
      if (['plugin.list', 'plugin.get', 'plugin.ui_manifest'].includes(route)) await answers.promise
      return answer(route, input)
    })
    const { address } = openAt(`${page}/voice`)
    expect(await screen.findByText('Loading...')).toBeVisible()
    await report()
    expect(address()).toBe(`${page}/voice`)
    answers.resolve()
    await heading('Voice')
    expect(address()).toBe(`${page}/voice`)
  })

  it.each([
    ['publishes nothing any more', () => undefined],
    ['publishes something that Cherry refuses', () => ({ settings: { titleKey: '', topics: [] } })]
  ])("gives way to the plugin's page when an updated plugin %s", async (_, declare) => {
    const { address } = openAt(`${page}/text`)
    await heading('Text')
    declaration = declare
    await report({ generation: 2 })
    await heading('Reader')
    expect(address()).toBe(page)
    expect(screen.queryByText('Loading...')).toBeNull()
  })

  it.each([
    ['an unknown topic', withTopics],
    ['a plugin without topics', withoutTopics]
  ])("replaces the address of %s with the plugin's page", async (_, declare) => {
    declaration = declare
    await report()
    const { address, router } = openAt('/app/marketplace', `${page}/missing`)
    await heading('Reader')
    expect(address()).toBe(page)
    act(() => router.history.back())
    await waitFor(() => expect(address()).toBe('/app/marketplace'))
  })

  it("replaces the address of a topic in a local package with the plugin's page", async () => {
    local = true
    declaration = () => undefined
    state = { ...state, runtimeState: 'dormant', generation: 0 }
    const { address } = openAt(`${page}/text`)
    await heading('Reader')
    expect(address()).toBe(page)
  })

  it("gives way to the plugin's page, with its permissions, when the plugin is switched off", async () => {
    await report()
    const { address } = openAt(`${page}/text`)
    await heading('Text')
    await report({ installState: 'installed-disabled', runtimeState: 'dormant' })
    await heading('Reader')
    expect(address()).toBe(page)
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Permissions' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /^Requested host access/ }))
    expect(await screen.findByRole('switch', { name: 'List agents' })).toBeVisible()
  })
})

describe('the Permissions page', () => {
  it('shows permissions and package details, and stays open while the plugin restarts', async () => {
    await report()
    const { address } = openAt(`${page}/permissions`)
    await heading('Permissions')
    const access = await screen.findByRole('switch', { name: 'List agents' })
    expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull()
    expect(screen.getByText('MIT')).toBeVisible()
    expect(screen.queryByText('Language')).toBeNull()
    expect(menu().getByRole('button', { name: 'Permissions' })).toHaveAttribute('aria-current', 'page')

    access.focus()
    await report({ runtimeState: 'draining' })
    expect(access).toHaveFocus()
    expect(menu().getByRole('button', { name: 'Back to Reader' })).toBeVisible()
    await report({ runtimeState: 'active', generation: 2 })
    expect(access).toHaveFocus()
    expect(address()).toBe(`${page}/permissions`)
  })
})

describe('host controls on a topic page', () => {
  const control = (entry: object) => () => ({
    settings: { titleKey: 'Reader', topics: withTopics().settings.topics, schema: [{ topic: 'text', ...entry }] }
  })
  const size = control({
    key: 'size',
    type: 'number',
    labelKey: 'Size',
    defaultValue: 28,
    control: { kind: 'slider', min: 16, max: 72 }
  })
  const saves = () => request.mock.calls.filter(([route]) => route === 'plugin.settings.set').map(([, input]) => input)

  it('saves and resets a number with a slider', async () => {
    const user = userEvent.setup()
    declaration = size
    await report()
    openAt(`${page}/text`)
    const slider = await screen.findByRole('slider', { name: 'Size' })
    slider.focus()
    await user.keyboard('{ArrowRight}')
    await waitFor(() => expect(values.size).toBe(29))
    expect(slider).toHaveAttribute('aria-valuenow', '29')
    expect(screen.getByText('29')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Reset to default' }))
    await waitFor(() => expect(values.size).toBe(28))
    expect(slider).toHaveAttribute('aria-valuenow', '28')
    expect(saves()).toHaveLength(2)
  })

  it('saves a drag once, on release, and shows a reset after a drag that ended where it began', async () => {
    declaration = size
    values = { size: 40 }
    await report()
    openAt(`${page}/text`)
    const thumb = await screen.findByRole('slider', { name: 'Size' })
    const track = thumb.closest<HTMLElement>('[data-slot="slider"]')!
    // One pixel per step from 16 to 72.
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 56, 10))
    Object.assign(track, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn(), hasPointerCapture: () => true })
    // jsdom has no PointerEvent, and React reads the same fields from a mouse event.
    const pointer = (type: string, size: number) =>
      fireEvent(track, new MouseEvent(type, { bubbles: true, cancelable: true, clientX: size - 16 }))
    const drag = (from: number, ...path: number[]) => {
      pointer('pointerdown', from)
      for (const size of path) pointer('pointermove', size)
    }

    drag(40, 50, 60)
    expect(thumb).toHaveAttribute('aria-valuenow', '60')
    expect(saves()).toEqual([])
    pointer('pointerup', 60)
    await waitFor(() => expect(saves()).toEqual([expect.objectContaining({ key: 'size', value: 60 })]))

    drag(60, 30, 60)
    pointer('pointerup', 60)
    await userEvent.click(screen.getByRole('button', { name: 'Reset to default' }))
    await waitFor(() => expect(values.size).toBe(28))
    expect(thumb).toHaveAttribute('aria-valuenow', '28')
    expect(saves()).toHaveLength(2)
  })

  it('returns the slider to the saved value when saving fails', async () => {
    declaration = size
    await report()
    openAt(`${page}/text`)
    const slider = await screen.findByRole('slider', { name: 'Size' })
    const respond = request.getMockImplementation()!
    request.mockImplementation(async (route: string, input: unknown) => {
      if (route === 'plugin.settings.set') throw new Error('disk full')
      return respond(route, input)
    })
    slider.focus()
    await userEvent.keyboard('{End}')
    await waitFor(() => expect(saves()).toHaveLength(1))
    await waitFor(() => expect(slider).toHaveAttribute('aria-valuenow', '28'))
  })

  it('saves and resets a choice with segments', async () => {
    const user = userEvent.setup()
    declaration = control({
      key: 'theme',
      type: 'select',
      labelKey: 'Theme',
      defaultValue: 'dark',
      options: [
        { value: 'dark', labelKey: 'Dark' },
        { value: 'sepia', labelKey: 'Sepia' }
      ],
      control: { kind: 'segmented' }
    })
    await report()
    openAt(`${page}/text`)
    const group = within(await screen.findByRole('radiogroup', { name: 'Theme' }))
    expect(group.getByRole('radio', { name: 'Dark' })).toBeChecked()
    await user.click(group.getByRole('radio', { name: 'Sepia' }))
    await waitFor(() => expect(values.theme).toBe('sepia'))
    await user.click(screen.getByRole('button', { name: 'Reset to default' }))
    await waitFor(() => expect(values.theme).toBe('dark'))
    expect(group.getByRole('radio', { name: 'Dark' })).toBeChecked()
  })

  it.each([
    ['local-models', 'Local Models', '/settings/local-models'],
    ['providers', 'Model Provider', '/settings/provider']
  ])('opens the %s page from a link that stores nothing', async (target, name, path) => {
    const opened = vi.fn()
    const open = (event: Event) => {
      event.preventDefault()
      opened((event as OpenMainRouteEvent).detail.path)
    }
    window.addEventListener(OPEN_MAIN_ROUTE_EVENT, open)
    declaration = control({ labelKey: 'Speech', control: { kind: 'settings-link', page: target } })
    await report()
    openAt(`${page}/text`)
    await userEvent.click(await screen.findByRole('button', { name }))
    window.removeEventListener(OPEN_MAIN_ROUTE_EVENT, open)
    expect(opened).toHaveBeenCalledExactlyOnceWith(path)
    expect(saves()).toEqual([])
  })

  it('keeps a link apart from a setting whose key is a number', async () => {
    const errors = vi.spyOn(console, 'error')
    declaration = () => ({
      settings: {
        titleKey: 'Reader',
        topics: withTopics().settings.topics,
        schema: [
          { topic: 'text', labelKey: 'Speech', control: { kind: 'settings-link', page: 'local-models' } },
          { key: '0', topic: 'text', type: 'boolean', labelKey: 'Zero', defaultValue: false }
        ]
      }
    })
    await report()
    openAt(`${page}/text`)
    expect(await screen.findByRole('button', { name: 'Local Models' })).toBeVisible()
    expect(screen.getByText('Zero')).toBeVisible()
    expect(errors.mock.calls.filter(([message]) => String(message).includes('same key'))).toEqual([])
    errors.mockRestore()
  })

  it('moves an explanation behind an info icon when the plugin asks for it', async () => {
    const user = userEvent.setup()
    const help = 'Headings grow with the text.'
    declaration = control({
      key: 'large',
      type: 'boolean',
      labelKey: 'Large text',
      descriptionKey: help,
      descriptionStyle: 'tooltip',
      defaultValue: false
    })
    await report()
    openAt(`${page}/text`)
    const icon = await screen.findByRole('button', { name: help })
    expect(screen.queryByText(help)).toBeNull()

    await user.hover(icon)
    expect(await screen.findByRole('tooltip')).toHaveTextContent(help)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    await user.unhover(icon)

    await user.pointer({ keys: '[TouchA]', target: icon })
    expect(await screen.findByRole('tooltip')).toHaveTextContent(help)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())

    act(() => icon.blur())
    await user.tab({ shift: true })
    await user.tab()
    act(() => icon.focus())
    expect(await screen.findByRole('tooltip')).toHaveTextContent(help)
    expect(saves()).toEqual([])
  })
})

describe('a plugin that ships with Cherry Studio', () => {
  const saveSize = { current: (_: number) => {} }

  /** Its values live in the renderer, so nothing asks the package for them. */
  function SizeValue({ children }: PluginTopicValuesProps) {
    const { t } = usePluginTranslation()
    const [size, setSize] = useState(28)
    useEffect(() => void (saveSize.current = setSize), [])
    return children({ text: { label: t('size', { size }), ...(size > 40 && { attention: t('too-large') }) } })
  }

  let plugin: { dispose(): void }
  beforeEach(() => {
    plugin = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: pluginId,
        icon: Type,
        i18n: { resources: { 'en-us': { size: 'Size {{size}}', 'too-large': 'Too large to read' } } },
        settings: {
          titleKey: 'Reader',
          topics: [
            {
              id: 'text',
              titleKey: 'Text',
              icon: Type,
              component: ({ enabled }) => <p>{enabled ? 'Drag to change the size' : 'Off'}</p>
            }
          ],
          topicValues: SizeValue,
          permissionsPage: false
        },
        setup() {}
      })
    )
  })
  afterEach(() => plugin.dispose())

  it('draws a topic itself, keeps its value current and needs no Permissions page', async () => {
    const user = userEvent.setup()
    const { address } = openAt(page)
    const row = await screen.findByRole('button', { name: 'Text' })
    expect(row).toHaveAccessibleDescription('Size 28')
    expect(screen.queryByRole('button', { name: 'Permissions' })).toBeNull()
    act(() => saveSize.current(48))
    expect(row).toHaveAccessibleDescription('Size 48')

    await user.click(row)
    await heading('Text')
    expect(address()).toBe(`${page}/text`)
    expect(screen.getByText('Drag to change the size')).toBeVisible()
    expect(menu().queryByRole('button', { name: 'Permissions' })).toBeNull()
    act(() => saveSize.current(60))
    expect(menu().getByRole('button', { name: 'Too large to read' })).toBeVisible()
    expect(request).not.toHaveBeenCalledWith('plugin.surface.topics', expect.anything())
  })

  it("leads from the address of a Permissions page it doesn't have to its own page", async () => {
    const { address } = openAt(`${page}/permissions`)
    await heading('Reader')
    expect(address()).toBe(page)
  })
})
