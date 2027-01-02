import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { useState } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { ScrollArea } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'

import type { SkillRegistrySource } from '../registrySkills'
import { RegistrySkillsCatalog } from '../RegistrySkillsCatalog'
import { SkillSourceMenu } from '../SkillSourceMenu'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))

const pdf = {
  id: 'pdf',
  name: 'PDF tools',
  namespace: '@anthropics/skills/pdf',
  description: 'Work with PDF documents',
  sourceUrl: 'https://github.com/anthropics/skills/tree/main/skills/pdf',
  metadata: { repoOwner: 'anthropics', repoName: 'skills', directoryPath: 'skills/pdf' }
}

function Catalog() {
  const [source, setSource] = useState<SkillRegistrySource>('skills.sh')
  const [query, setQuery] = useState('')
  return (
    <>
      <SkillSourceMenu
        sourceId={source}
        onSelect={(id) => setSource(id as SkillRegistrySource)}
        active
        refreshing={false}
        onRefresh={() => {}}
      />
      <input aria-label="Search skills" value={query} onChange={(event) => setQuery(event.target.value)} />
      <ScrollArea viewportProps={{ 'aria-label': 'Skill catalog', tabIndex: 0 }}>
        <RegistrySkillsCatalog key={source} source={source} query={query} active />
      </ScrollArea>
    </>
  )
}

beforeEach(async () => {
  await i18next.changeLanguage('en-us')
  MockUseDataApiUtils.resetMocks()
  MockUsePreferenceUtils.setPreferenceValue('ui.marketplace.skill_sources', [])
  Element.prototype.scrollTo = vi.fn()
  vi.mocked(ipcApi.request).mockReset()
  vi.mocked(ipcApi.request).mockResolvedValue({ success: true, data: { id: 'installed-pdf' } })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('switches registries, browses subsequent raw offsets, searches and installs the chosen directory from details', async () => {
  const user = userEvent.setup()
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      urls.push(input)
      const url = new URL(input)
      const body =
        url.hostname === 'skills.sh'
          ? {
              skills: [{ skillId: 'react', name: 'React patterns', source: 'owner/repo', installs: 12 }],
              page: 0,
              hasMore: false
            }
          : url.searchParams.has('q')
            ? { skills: [pdf] }
            : url.searchParams.get('offset') === '0'
              ? { skills: [{ ...pdf, metadata: null }], offset: 0, limit: 20, total: 2 }
              : { skills: [pdf], offset: 1, limit: 20, total: 2 }
      return { ok: true, json: async () => body }
    })
  )
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <Catalog />
    </SWRConfig>
  )
  expect(await screen.findByText('React patterns')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Skill source: skills.sh' }))
  await user.click(screen.getByRole('menuitemradio', { name: 'claude-plugins' }))
  expect(screen.getByRole('button', { name: 'Skill source: claude-plugins' })).toBeVisible()
  expect(await screen.findByText('PDF tools')).toBeVisible()
  expect(screen.queryByText('React patterns')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /remove subscription/i })).not.toBeInTheDocument()
  expect(urls).toContain('https://api.claude-plugins.dev/api/skills/search?limit=20&offset=1')
  await user.type(screen.getByRole('textbox', { name: 'Search skills' }), 'pdf')
  await waitFor(() => expect(urls).toContain('https://api.claude-plugins.dev/api/skills/search?q=pdf&limit=20'))
  await user.click(await screen.findByRole('button', { name: /PDF tools Work with PDF/ }))
  await user.click(screen.getByRole('button', { name: 'Install now' }))
  await waitFor(() =>
    expect(ipcApi.request).toHaveBeenCalledWith('skill.install', {
      installSource: 'claude-plugins:anthropics/skills/skills/pdf'
    })
  )
})

it('recovers from a failed catalog request through retry and shows an empty catalog', async () => {
  const user = userEvent.setup()
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({
        ok: true,
        json: async () => ({ skills: [], offset: 0, limit: 20, total: 0 })
      })
  )
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <RegistrySkillsCatalog source="claude-plugins.dev" query="" active />
    </SWRConfig>
  )
  expect(await screen.findByRole('alert')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('No resources found')).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('reveals more skills at the scroll sentinel and returns keyboard focus after closing details', async () => {
  const user = userEvent.setup()
  let intersect: IntersectionObserverCallback | undefined
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        intersect = callback
      }
      observe() {}
      disconnect() {}
    }
  )
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        skills: Array.from({ length: 31 }, (_, index) => ({
          skillId: 'skill-' + index,
          name: 'Skill ' + index,
          source: 'owner/repo-' + index,
          installs: 1
        })),
        page: 0,
        hasMore: false
      })
    })
  )
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <Catalog />
    </SWRConfig>
  )
  expect(await screen.findByText('Skill 0')).toBeVisible()
  expect(screen.queryByText('Skill 30')).not.toBeInTheDocument()
  await act(async () => {
    intersect?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
  })
  expect(await screen.findByText('Skill 30')).toBeVisible()
  const opener = screen.getByRole('button', { name: /^Skill 30 / })
  vi.mocked(ipcApi.request).mockResolvedValueOnce([
    { name: 'skill-30', installSource: 'skills.sh:owner/repo-30/skill-30', description: 'From the descriptor' }
  ])
  await user.click(opener)
  await waitFor(() => expect(screen.getByRole('dialog')).toHaveAccessibleDescription('From the descriptor'))
  vi.mocked(ipcApi.request).mockResolvedValueOnce([])
  await user.click(screen.getByRole('button', { name: 'Install now' }))
  expect(ipcApi.request).toHaveBeenCalledWith('skill.marketplace.install_repo', {
    installSources: ['skills.sh:owner/repo-30/skill-30']
  })
  expect(screen.getByRole('dialog')).toBeVisible()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(opener).toHaveFocus())
})

it('merges repositories across pages, skips sites and installs a discovered member by name', async () => {
  const user = userEvent.setup()
  const pages = [
    [
      ['open.feishu.cn', 'lark-doc'],
      ['owner/repo', 'first']
    ],
    [
      ['Owner/Repo', 'second'],
      ['owner/repo', 'first']
    ]
  ]
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const page = Number(url.split('/').at(-1))
      return {
        ok: true,
        json: async () => ({
          page,
          hasMore: page === 0,
          skills: pages[page].map(([source, name]) => ({ source, name, skillId: name, installs: 5 }))
        })
      }
    })
  )
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <Catalog />
    </SWRConfig>
  )
  const group = await screen.findByRole('button', { name: /owner\/repo.*second/ })
  expect(screen.queryByText('lark-doc')).toBeNull()
  expect(ipcApi.request).not.toHaveBeenCalledWith('skill.marketplace.scan_repo', expect.anything())
  vi.mocked(ipcApi.request)
    .mockResolvedValueOnce(['first', 'third'].map((name) => ({ name, installSource: 'skills.sh:owner/repo/' + name })))
    .mockResolvedValueOnce([])
  await user.click(group)
  await user.click(await screen.findByRole('checkbox', { name: 'third' }))
  await user.click(screen.getByRole('button', { name: /Install now/ }))
  await waitFor(() =>
    expect(ipcApi.request).toHaveBeenCalledWith('skill.marketplace.install_repo', {
      installSources: ['skills.sh:owner/repo/third']
    })
  )
})

it('keeps search matches on scan failure, retries discovery and reuses the successful scan', async () => {
  const user = userEvent.setup()
  const skills = ['alpha', 'beta'].map((name) => ({
    source: 'org/tools',
    id: 'org/tools/' + name,
    skillId: name,
    name,
    installs: 1
  }))
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, json: async () => ({ skills, query: 'tools', count: 2 }) }))
  )
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <RegistrySkillsCatalog source="skills.sh" query="tools" active />
    </SWRConfig>
  )
  expect(screen.getByRole('status')).toBeVisible()
  const opener = await screen.findByRole('button', { name: /org\/tools/ })
  const request = vi.mocked(ipcApi.request)
  request
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce([{ name: 'gamma', installSource: 'skills.sh:org/tools/gamma' }])
  await user.click(opener)
  await screen.findByRole('alert')
  expect(screen.getByRole('checkbox', { name: 'alpha' })).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByRole('checkbox', { name: 'gamma' })
  await user.keyboard('{Escape}')
  await waitFor(() => expect(opener).toHaveFocus())
  await user.click(opener)
  await screen.findByRole('checkbox', { name: 'gamma' })
  expect(request.mock.calls.filter(([key]) => key === 'skill.marketplace.scan_repo')).toHaveLength(2)
  request
    .mockResolvedValueOnce([{ installSource: 'skills.sh:org/tools/beta', error: 'beta failed' }])
    .mockResolvedValueOnce([])
  await user.click(screen.getByRole('button', { name: 'Select All' }))
  await user.click(screen.getByRole('button', { name: /Install now/ }))
  await screen.findByText('beta failed')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Install now (1)' })).toBeEnabled())
  await user.click(screen.getByRole('button', { name: /Install now/ }))
  await waitFor(() => expect(screen.queryByText('beta failed')).toBeNull())
  expect(
    request.mock.calls.filter(([key]) => key === 'skill.marketplace.install_repo').map(([, input]) => input)
  ).toEqual([
    { installSources: ['skills.sh:org/tools/alpha', 'skills.sh:org/tools/beta', 'skills.sh:org/tools/gamma'] },
    { installSources: ['skills.sh:org/tools/beta'] }
  ])
})

it('groups claude-plugins by repo and preserves distinct paths for matching names', async () => {
  const user = userEvent.setup()
  const skill = (path: string) => ({
    ...pdf,
    id: path,
    sourceUrl: 'https://github.com/anthropics/skills/tree/main/' + path,
    metadata: { ...pdf.metadata, directoryPath: path }
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ skills: [skill('one/pdf'), skill('two/pdf')], offset: 0, limit: 20, total: 2 })
    }))
  )
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <RegistrySkillsCatalog source="claude-plugins.dev" query="" active />
    </SWRConfig>
  )
  const opener = await screen.findByRole('button', { name: /anthropics\/skills/ })
  vi.mocked(ipcApi.request)
    .mockResolvedValueOnce(
      ['one/pdf', 'two/pdf', 'extra/pdf'].map((path) => ({
        name: 'PDF tools',
        description: 'Tools in ' + path,
        installSource: 'claude-plugins:anthropics/skills/' + path
      }))
    )
    .mockResolvedValueOnce([])
  await user.click(opener)
  expect(await screen.findByText('extra/pdf')).toBeVisible()
  expect(screen.getAllByRole('checkbox')).toHaveLength(3)
  await user.click(screen.getByText('two/pdf'))
  expect(await screen.findByText('Tools in two/pdf')).toBeVisible()
  const second = screen.getByRole('checkbox', { name: 'PDF tools · two/pdf' })
  expect(second).not.toBeChecked()
  await user.click(second)
  await user.click(screen.getByText('extra/pdf'))
  expect(screen.getByText('Tools in extra/pdf')).toBeVisible()
  expect(screen.queryByText('Tools in two/pdf')).toBeNull()
  expect(second).toBeChecked()
  expect(vi.mocked(ipcApi.request).mock.calls.filter(([key]) => key === 'skill.marketplace.scan_repo')).toHaveLength(1)
  await user.click(screen.getByRole('checkbox', { name: 'PDF tools · extra/pdf' }))
  await user.click(screen.getByRole('button', { name: /Install now/ }))
  await waitFor(() =>
    expect(ipcApi.request).toHaveBeenCalledWith('skill.marketplace.install_repo', {
      installSources: ['claude-plugins:anthropics/skills/two/pdf', 'claude-plugins:anthropics/skills/extra/pdf']
    })
  )
})

it('marks a canonical lowercase skills.sh entry as installed for a legacy mixed-case install only when aliased', async () => {
  const user = userEvent.setup()
  const makeInstalledSkill = (id: string, sourceUrl: string): InstalledSkill => ({
    id,
    name: 'de-AI-writing',
    description: null,
    folderName: 'skill-de-ai-writing-17429bd6',
    source: 'plugin',
    sourceUrl,
    sourcePluginId: 'skill-de-ai-writing-17429bd6',
    namespace: null,
    author: null,
    version: '1.0.0',
    sourceTags: [],
    contentHash: 'hash',
    isGlobalEnabled: true,
    mirrorEnabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    isEnabled: true
  })

  MockUseDataApiUtils.mockQueryData('/skills', [
    makeInstalledSkill('installed-mixed', 'https://skills.sh/owner/repo/de-AI-writing')
  ])
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        page: 0,
        hasMore: false,
        skills: [
          { source: 'owner/repo', skillId: 'de-ai-writing', name: 'de-AI-writing', installs: 10 },
          { source: 'owner/repo', skillId: 'other-skill', name: 'other-skill', installs: 5 }
        ]
      })
    }))
  )
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <RegistrySkillsCatalog source="skills.sh" query="" active />
    </SWRConfig>
  )
  const opener = await screen.findByRole('button', { name: /owner\/repo/ })
  vi.mocked(ipcApi.request).mockResolvedValueOnce([
    {
      name: 'de-AI-writing',
      description: 'Unified descriptor',
      installSource: 'skills.sh:owner/repo/de-ai-writing',
      aliasInstallSources: ['skills.sh:owner/repo/de-AI-writing']
    },
    {
      name: 'other-skill',
      description: 'Another skill',
      installSource: 'skills.sh:owner/repo/other-skill'
    }
  ])
  await user.click(opener)
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'de-AI-writing' })).toBeNull())
  expect(screen.getByRole('button', { name: /de-AI-writing.*Installed/i })).toBeVisible()
  expect(screen.getByRole('checkbox', { name: 'other-skill' })).toBeEnabled()
  cleanup()

  MockUseDataApiUtils.mockQueryData('/skills', [
    makeInstalledSkill('installed-distinct', 'https://skills.sh/owner/distinct/de-AI-writing')
  ])
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        page: 0,
        hasMore: false,
        skills: [
          { source: 'owner/distinct', skillId: 'de-AI-writing', name: 'de-AI-writing', installs: 10 },
          { source: 'owner/distinct', skillId: 'de-ai-writing', name: 'de-ai-writing', installs: 5 }
        ]
      })
    }))
  )
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <RegistrySkillsCatalog source="skills.sh" query="" active />
    </SWRConfig>
  )
  const distinctOpener = await screen.findByRole('button', { name: /owner\/distinct/ })
  vi.mocked(ipcApi.request).mockResolvedValueOnce([
    { name: 'de-AI-writing', installSource: 'skills.sh:owner/distinct/de-AI-writing' },
    { name: 'de-ai-writing', installSource: 'skills.sh:owner/distinct/de-ai-writing' }
  ])
  await user.click(distinctOpener)
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'de-AI-writing' })).toBeNull())
  expect(screen.getByRole('checkbox', { name: 'de-ai-writing' })).toBeEnabled()
  cleanup()

  MockUseDataApiUtils.mockQueryData('/skills', [
    makeInstalledSkill(
      'installed-singleton',
      'https://skills.sh/oubigfa/de-ai-prompt-enhancer-writer-booster-skill/de-AI-writing'
    )
  ])
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        page: 0,
        hasMore: false,
        skills: [
          {
            source: 'oubigfa/de-ai-prompt-enhancer-writer-booster-skill',
            skillId: 'de-ai-writing',
            name: 'de-AI-writing',
            installs: 10
          }
        ]
      })
    }))
  )
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <RegistrySkillsCatalog source="skills.sh" query="" active />
    </SWRConfig>
  )
  expect(await screen.findByRole('button', { name: 'Added: de-AI-writing' })).toBeDisabled()
})
