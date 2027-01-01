import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, cleanup, fireEvent, render, type RenderResult, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Activity, type ComponentProps, type ReactNode, useState } from 'react'
import type * as ReactHookForm from 'react-hook-form'
import { useWatch } from 'react-hook-form'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AutoConfigProgressView } from '@renderer/hooks/resourceCatalog'
import { toast } from '@renderer/services/toast'
import { getPermissionModeCards } from '@renderer/utils/agent'
import type { AgentType } from '@shared/data/types/agent'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { ResourceCreateWizardFormValues, ResourceCreateWizardKind } from '../types'

const mcpStepState = vi.hoisted(() => ({ pending: false, snapshotRead: vi.fn(() => ['Reviewed server']) }))

const manualMcp = vi.hoisted(() => ({ install: vi.fn<() => Promise<McpServer>>() }))

const autoConfigure = vi.hoisted(() => ({
  ready: true,
  generate:
    vi.fn<
      (input: {
        purpose: string
        name: string
        signal: AbortSignal
        onProgress?: (progress: AutoConfigProgressView) => void
      }) => Promise<unknown>
    >(),
  installFeaturedMcpServers: vi.fn<(ids: string[]) => Promise<string[]>>()
}))

const modelHook = vi.hoisted(() => ({
  defaultModel: undefined as Model | undefined,
  extraModels: [] as Model[],
  defaultProvider: { id: 'provider', name: 'Provider', isEnabled: true } as Provider | undefined,
  agentModelFilter: vi.fn<(agentType: AgentType | undefined, model: Model, provider?: Provider) => boolean>(() => true),
  unavailableModelIds: new Set<string>()
}))

function makeModel(id: UniqueModelId = 'provider::default'): Model {
  return {
    id,
    providerId: 'provider',
    apiModelId: id.split('::')[1],
    name: 'Default model',
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  }
}

// Interpolated values are appended so assertions can read them (`key:1/2`).
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: unknown) =>
      options && typeof options === 'object' ? `${key}:${Object.values(options).join('/')}` : key
  })
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useDefaultModel: () => ({ defaultModel: modelHook.defaultModel, isDefaultModelLoading: false }),
  useModels: () => ({
    models: [...modelHook.extraModels, ...(modelHook.defaultModel?.isEnabled ? [modelHook.defaultModel] : [])]
  }),
  useModelById: (id: string | null) => ({ model: id === 'provider::model' ? { name: 'Picked model' } : undefined })
}))

// Installed catalogs the result page resolves names from.
vi.mock('@renderer/hooks/useSkills', () => ({
  useInstalledSkills: () => ({
    skills: [
      { id: 'skill-builtin', name: 'Builtin skill', source: 'builtin', folderName: 'cherry-browser' },
      { id: 'skill-review', name: 'Review skill', source: 'local' },
      { id: 'skill-unused', name: 'Unused skill', source: 'local' }
    ]
  }),
  useReconcileSkillsOnOpen: vi.fn()
}))
vi.mock('@renderer/hooks/useKnowledgeBase', () => ({
  useKnowledgeBases: () => ({
    bases: [
      { id: 'kb-docs', name: 'Docs' },
      { id: 'knowledge-draft', name: 'Draft base' }
    ]
  }),
  useCreateKnowledgeBase: () => ({ createBase: vi.fn(), isCreating: false })
}))
vi.mock('@renderer/hooks/useMcpServer', () => ({
  useMcpServers: () => ({ mcpServers: [{ id: 'mcp-github', name: 'GitHub' }] })
}))
vi.mock('@renderer/components/cherryCloud/CherryCloudModelSelector', () => ({ CherryCloudModelSelector: () => null }))
vi.mock('../../edit', () => ({
  ResourceEditDialogHost: ({ target }: { target: { kind: string; id: string } }) => (
    <div data-testid="edit-host">{`${target.kind}:${target.id}`}</div>
  )
}))

vi.mock('@renderer/hooks/useCherryCloudModelAvailability', () => ({
  useCherryCloudModelAvailability: () => ({
    isModelHidden: () => false,
    isModelUnavailable: (model: Model) => modelHook.unavailableModelIds.has(model.id),
    getModelDescription: () => undefined
  })
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviderById: () => ({ provider: modelHook.defaultProvider })
}))

vi.mock('@renderer/hooks/agent/useAgentModelFilter', () => ({
  useAgentModelFilter: (agentType: AgentType | undefined) => (model: Model, provider?: Provider) =>
    modelHook.agentModelFilter(agentType, model, provider)
}))

// Mock the step bodies so the wizard shell (navigation, validation gate, submit
// mapping) is exercised in isolation. BasicInfoStep fills the fields that gate
// the Next button; SystemPromptStep fills the prompt.
vi.mock('../steps/AssistantMcpReviewStep', async () => {
  const { useEffect, useState } = await import('react')
  return {
    AssistantMcpReviewStep: ({
      form,
      active
    }: {
      form: { setValue: (name: string, value: unknown) => void }
      active: boolean
    }) => {
      const [snapshot] = useState(() => mcpStepState.snapshotRead())
      useEffect(() => {
        if (active && !mcpStepState.pending) form.setValue('reviewedMcpServerIds', [])
      }, [form, active])
      return <span data-testid="review-catalog">{snapshot.join(',')}</span>
    }
  }
})

vi.mock('../steps/BasicInfoStep', () => ({ BasicInfoStep: StepHarness }))
// The entry shares the basic step's fields (one form), so it gets the same harness.
vi.mock('../steps/AutoCreateEntry', () => ({ AutoCreateEntry: StepHarness }))
vi.mock('@renderer/hooks/resourceCatalog', () => ({
  useAgentMutationsById: () => ({ updateAgent: vi.fn() }),
  useResourceAutoConfigure: () => ({
    ready: autoConfigure.ready,
    generate: autoConfigure.generate,
    installFeaturedMcpServers: autoConfigure.installFeaturedMcpServers
  })
}))
vi.mock('@renderer/components/PromptEditorField', () => ({
  PromptEditorIconButton: ({ label, onClick }: { label: string; onClick: () => void }) => (
    <button type="button" onClick={onClick}>
      {label}
    </button>
  ),
  default: ({
    label,
    actions,
    value,
    onChange,
    editorLabel
  }: {
    label?: ReactNode
    actions?: ReactNode
    value: string
    onChange: (value: string) => void
    editorLabel?: string
  }) => (
    <div>
      {label}
      {actions}
      <textarea aria-label={editorLabel} value={value} onChange={(event) => onChange(event.target.value)} />
    </div>
  )
}))
vi.mock('../steps/SystemPromptStep', () => ({
  SystemPromptStep: ({ form }: { form: ReactHookForm.UseFormReturn<ResourceCreateWizardFormValues> }) => (
    <>
      <textarea aria-label="draft prompt" {...form.register('prompt')} />
      <button type="button" onClick={() => form.setValue('prompt', 'be helpful')}>
        fill system prompt
      </button>
    </>
  )
}))
vi.mock('../steps/KnowledgeStep', () => ({
  KnowledgeStep: vi.fn(({ form }: { form: ReactHookForm.UseFormReturn<ResourceCreateWizardFormValues> }) => (
    <div data-testid="knowledge-step">
      <DraftValues form={form} />
      <button type="button" onClick={() => form.setValue('knowledgeBaseIds', ['knowledge-draft'])}>
        select knowledge base
      </button>
    </div>
  ))
}))
vi.mock('../steps/CapabilityStep', () => ({
  CapabilityStep: ({ form }: { form: ReactHookForm.UseFormReturn<ResourceCreateWizardFormValues> }) => (
    <div data-testid="capability-step">
      <button type="button" onClick={() => form.setValue('skillIds', ['skill-review'])}>
        select skill
      </button>
    </div>
  )
}))
// The tools and advanced steps run for real; only their catalog-backed and Radix-select fields are stubbed.
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openSettingsTab: vi.fn() }))
vi.mock('@renderer/components/resourceCatalog/dialogs/components/McpCapabilityList', () => ({
  McpCapabilityList: ({
    onSelectedIdsChange,
    onFeaturedInstall
  }: {
    onSelectedIdsChange: (ids: string[]) => void
    onFeaturedInstall: (install: Promise<McpServer>) => Promise<void>
  }) => (
    <>
      <button type="button" onClick={() => onSelectedIdsChange(['mcp-github'])}>
        select MCP server
      </button>
      <button type="button" onClick={() => void onFeaturedInstall(manualMcp.install())}>
        install featured MCP
      </button>
    </>
  )
}))
vi.mock('@renderer/components/resourceCatalog/dialogs/components/ReplyLanguageSelect', () => ({
  ReplyLanguageSelect: ({
    onChange
  }: {
    onChange: (patch: { languageMode: 'custom'; languageCustom: string }) => void
  }) => (
    <button type="button" onClick={() => onChange({ languageMode: 'custom', languageCustom: '日本語' })}>
      reply in Japanese
    </button>
  )
}))

import { buildCreateAgentCommand } from '@shared/ai/agentCreateCommand'
import { pickRandomCherryIpAvatar } from '@shared/utils/cherryIpAvatar'

import { AgentEditDialog } from '../../edit/AgentEditDialog'
import { ResourceCreateWizard } from '../ResourceCreateWizard'
import { KnowledgeStep } from '../steps/KnowledgeStep'

const NEXT = 'library.config.dialogs.create.next'
const CREATE = 'library.config.dialogs.create.submit'
const CANCEL = 'common.cancel'
const MANUAL = 'library.config.dialogs.create.auto.manual'
const AUTO = 'library.config.dialogs.create.auto.submit'
const START = 'library.config.dialogs.create.result.start'
const ADJUST = 'library.config.dialogs.create.result.adjust'
const PROMPT_ROW = 'library.config.prompt.label'
const AGENT_PROMPT = 'library.config.agent.prompt.instructions_label'
const AGENT_PROMPT_ROW = 'library.config.agent.prompt.block.instructions'
const PERMISSION_ROW = 'library.config.agent.section.permission.title'
const TOOLS_ROW = 'library.config.agent.section.tools.tab.tools'
const SKILLS_ROW = 'library.config.agent.section.tools.tab.skills'
const MCP_ROW = 'library.config.agent.section.tools.tab.mcp'
const KNOWLEDGE_ROW = 'library.config.dialogs.create.step.knowledge'
const RESULT = 'library.config.dialogs.create.result'
const LIST_SEPARATOR = `${RESULT}.list_separator`

/** The value cell of a result-page summary row. */
const summaryValue = (label: string) => screen.getByText(label).nextElementSibling

/** The dialog's own X button (its sr-only label is not exposed in jsdom). */
const dialogCloseButton = () => document.querySelector<HTMLElement>('[data-slot="dialog-close"]')!

const BASIC = /library\.config\.dialogs\.create\.step\.basic$/
const KNOWLEDGE = /library\.config\.dialogs\.create\.step\.knowledge$/
const DEFAULT_AGENT_SETTINGS_PAYLOAD = {
  disabledTools: [],
  channels: [],
  agentSettings: {
    languageMode: 'inherit',
    languageCustom: '',
    envVarsText: ''
  }
}
const onSubmitSpy = vi.fn()
const UPLOADED_AVATAR = { data: new Uint8Array([1, 2, 3]), previewUrl: 'data:image/webp;base64,AQID' }
const draft = {
  name: '  Activity draft  ',
  description: '  Description preserved across tabs  ',
  prompt: `  DRAFT_START
${'Keep every instruction across tab switches.\n'.repeat(40)}DRAFT_END  `
}

function StepHarness({
  form,
  fallbackAvatar
}: {
  form: ReactHookForm.UseFormReturn<ResourceCreateWizardFormValues>
  fallbackAvatar?: string
}) {
  const modelId = useWatch({ control: form.control, name: 'modelId' })
  const name = useWatch({ control: form.control, name: 'name' })

  return (
    <>
      <div data-testid="fallback-avatar">{fallbackAvatar}</div>
      <div data-testid="model-id">{modelId ?? 'empty'}</div>
      <div data-testid="name">{name || 'empty'}</div>
      <DraftValues form={form} />
      <input aria-label="draft name" {...form.register('name')} />
      <input aria-label="draft description" {...form.register('description')} />
      <button type="button" onClick={() => form.setValue('name', 'My Resource')}>
        fill name
      </button>
      <button
        type="button"
        onClick={() => {
          form.setValue('name', 'My Resource')
          form.setValue('modelId', 'provider::model')
        }}>
        fill basic
      </button>
      <button type="button" onClick={() => form.setValue('modelId', 'provider::model')}>
        fill model
      </button>
      <button type="button" onClick={() => form.setValue('avatar', '🦊', { shouldTouch: true })}>
        pick avatar
      </button>
      <button type="button" onClick={() => form.setValue('avatar', 'cherry-ip:sprout', { shouldTouch: true })}>
        pick sprout
      </button>
      <button type="button" onClick={() => form.setValue('avatarImage', UPLOADED_AVATAR, { shouldDirty: true })}>
        upload avatar
      </button>
      <button
        type="button"
        onClick={() => {
          form.setValue('name', 'My Local Codex')
          form.setValue('agentType', 'local')
          form.setValue('localProviderId', 'prov-codex')
          form.setValue('localPresetId', 'codex')
          form.setValue('localBrowserControl', 'disabled')
          form.setValue('modelId', null)
        }}>
        pick local codex
      </button>
      <button
        type="button"
        onClick={() => {
          form.setValue('name', 'My Local OpenClaw')
          form.setValue('agentType', 'local')
          form.setValue('localProviderId', 'prov-openclaw')
          form.setValue('localPresetId', 'openclaw')
          form.setValue('modelId', null)
        }}>
        pick local openclaw
      </button>
      {(['pi-durable', 'claude-code'] as const).map((runtime) => (
        <button
          key={runtime}
          type="button"
          onClick={() => {
            form.setValue('agentType', runtime)
            form.setValue('modelId', null)
            // The production permission select is a controlled Radix Select whose options follow the engine: a mode the
            // new engine does not offer is rewritten to one it does. Mirror that here, so a test can tell whether the
            // wizard puts the previous engine's own choice back.
            const cards = getPermissionModeCards(runtime)
            const current = form.getValues('permissionMode')
            if (current && !cards.some((card) => card.mode === current))
              form.setValue('permissionMode', cards[0].mode, { shouldDirty: true })
          }}>
          switch to {runtime}
        </button>
      ))}
      <button type="button" onClick={() => form.setValue('permissionMode', 'plan')}>
        use plan mode
      </button>
      <button
        type="button"
        onClick={() =>
          form.setValue('avatarImage', { data: new Uint8Array([7, 8, 9]), previewUrl: 'data:image/webp;base64,BwgJ' })
        }>
        choose draft image
      </button>
    </>
  )
}

function DraftValues({ form }: { form: ReactHookForm.UseFormReturn<ResourceCreateWizardFormValues> }) {
  const [name, description, prompt, knowledgeBaseIds, agentType, permissionMode, avatar] = useWatch({
    control: form.control,
    name: ['name', 'description', 'prompt', 'knowledgeBaseIds', 'agentType', 'permissionMode', 'avatar']
  })
  return (
    <>
      <div data-testid="draft-avatar">{avatar}</div>
      <div data-testid="draft-name">{name}</div>
      <div data-testid="draft-description">{description}</div>
      <div data-testid="draft-prompt">{prompt}</div>
      <div data-testid="knowledge-ids">{JSON.stringify(knowledgeBaseIds)}</div>
      <div data-testid="knowledge-count">{knowledgeBaseIds.length}</div>
      <div data-testid="agent-type">{agentType}</div>
      <div data-testid="permission-mode">{permissionMode}</div>
    </>
  )
}

function ActivityHost({
  visible,
  kind,
  initialName
}: {
  visible: boolean
  kind: ResourceCreateWizardKind
  initialName?: string
}) {
  const [open, setOpen] = useState(true)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        reopen wizard
      </button>
      <Activity mode={visible ? 'visible' : 'hidden'}>
        <div aria-label="wizard-activity">
          <ResourceCreateWizard
            kind={kind}
            open={open}
            onOpenChange={setOpen}
            onStartConversation={vi.fn()}
            onSubmit={onSubmitSpy}
            initialName={initialName}
          />
        </div>
      </Activity>
    </>
  )
}

async function hideAndShow(
  rerender: RenderResult['rerender'],
  props: { kind: ResourceCreateWizardKind; initialName?: string }
) {
  await act(async () => rerender(<ActivityHost {...props} visible={false} />))
  await waitFor(() => expect(screen.getByLabelText('wizard-activity')).not.toBeVisible())
  await act(async () => rerender(<ActivityHost {...props} visible />))
  await waitFor(() => expect(screen.getByLabelText('wizard-activity')).toBeVisible())
}

async function fillDraftToKnowledge(user: ReturnType<typeof userEvent.setup>, kind: ResourceCreateWizardKind) {
  await user.clear(screen.getByRole('textbox', { name: 'draft name' }))
  await user.type(screen.getByRole('textbox', { name: 'draft name' }), draft.name)
  await user.type(screen.getByRole('textbox', { name: 'draft description' }), draft.description)
  await user.click(screen.getByRole('button', { name: MANUAL }))
  await user.click(screen.getByRole('button', { name: NEXT }))
  if (kind === 'assistant') {
    await replacePrompt(user, 'draft prompt')
    await user.click(screen.getByRole('button', { name: NEXT }))
    await waitFor(() => expect(screen.getByRole('button', { name: NEXT })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: 'select knowledge base' }))
    return
  }
  // Agents: tools → skills → knowledge, then the prompt on the last step, then back to knowledge.
  await user.click(screen.getByRole('button', { name: NEXT }))
  expect(screen.getByTestId('capability-step')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: NEXT }))
  await user.click(screen.getByRole('button', { name: 'select knowledge base' }))
  await walkToLastStep(user)
  // Pi Durable edits its prompt on a page opened from the full prompt; other runtimes keep the plain editor.
  const piPromptRow = screen.queryByRole('button', { name: AGENT_PROMPT_ROW })
  if (piPromptRow) await user.click(piPromptRow)
  await replacePrompt(user, piPromptRow ? AGENT_PROMPT : 'draft prompt')
  await user.click(screen.getByRole('button', { name: KNOWLEDGE }))
}

/** Manual create prefills an Agent's empty prompt with the purpose; replace it with the draft. */
async function replacePrompt(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.clear(screen.getByRole('textbox', { name: label }))
  await user.paste(draft.prompt)
}

async function walkToLastStep(user: ReturnType<typeof userEvent.setup>) {
  while (screen.queryByRole('button', { name: NEXT })) await user.click(screen.getByRole('button', { name: NEXT }))
}

function expectDraft() {
  expect(screen.getByRole('button', { name: KNOWLEDGE })).toHaveAttribute('aria-current', 'step')
  expect(screen.getByTestId('draft-name').textContent).toBe(draft.name)
  expect(screen.getByTestId('draft-description').textContent).toBe(draft.description)
  expect(screen.getByTestId('draft-prompt').textContent).toBe(draft.prompt)
  expect(screen.getByTestId('knowledge-ids').textContent).toBe('["knowledge-draft"]')
  expect(screen.getByTestId('knowledge-count')).toHaveTextContent('1')
}

function expectDefaults(kind: ResourceCreateWizardKind, name = '') {
  expect(screen.getByRole('button', { name: MANUAL })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: BASIC })).not.toBeInTheDocument()
  expect(screen.getByRole('textbox', { name: 'draft name' })).toHaveValue(name)
  expect(screen.getByRole('textbox', { name: 'draft description' })).toHaveValue('')
  expect(screen.getByTestId('draft-prompt')).toBeEmptyDOMElement()
  expect(screen.getByTestId('knowledge-ids').textContent).toBe('[]')
  expect(screen.getByTestId('knowledge-count')).toHaveTextContent('0')
  expect(screen.getByTestId('agent-type')).toHaveTextContent(kind === 'agent' ? 'pi-durable' : 'claude-code')
  expect(screen.getByTestId('permission-mode')).toHaveTextContent(kind === 'agent' ? 'bypassPermissions' : 'auto')
}

afterEach(() => {
  cleanup()
  modelHook.extraModels = []
  onSubmitSpy.mockReset()
  mcpStepState.pending = false
  mcpStepState.snapshotRead.mockReturnValue(['Reviewed server'])
  modelHook.defaultModel = undefined
  modelHook.defaultProvider = { id: 'provider', name: 'Provider', isEnabled: true } as Provider
  modelHook.agentModelFilter.mockReset()
  modelHook.agentModelFilter.mockReturnValue(true)
  modelHook.unavailableModelIds.clear()
  autoConfigure.ready = true
  autoConfigure.generate.mockReset()
  autoConfigure.installFeaturedMcpServers.mockReset()
})

describe('ResourceCreateWizard', () => {
  it('blocks unresolved MCP selection without blocking back or cancel', async () => {
    const user = userEvent.setup()
    mcpStepState.pending = true
    modelHook.defaultModel = makeModel()
    const onOpenChange = vi.fn()
    const onSubmit = vi.fn()
    render(
      <ResourceCreateWizard
        kind="assistant"
        open
        initialName="New assistant"
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />
    )
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    expect(screen.getByRole('button', { name: NEXT })).toBeDisabled()
    expect(screen.getByRole('button', { name: CANCEL })).toBeEnabled()
    const back = screen.getByRole('button', { name: 'library.config.dialogs.create.back' })
    expect(back).toBeEnabled()
    await user.click(back)
    expect(screen.getByRole('textbox', { name: 'draft prompt' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: NEXT }))
    expect(screen.getByRole('button', { name: NEXT })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: CANCEL }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('asks before discarding a typed draft', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(<ResourceCreateWizard kind="agent" open onOpenChange={onOpenChange} onSubmit={vi.fn()} />)

    await user.type(screen.getByRole('textbox', { name: 'draft name' }), 'Draft agent')
    fireEvent.click(dialogCloseButton())
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    await user.click(screen.getByRole('button', { name: 'common.discard_changes' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
  it('preserves image bytes across steps and a failed submit, guards repeated activation, and resets on reopen', async () => {
    const user = userEvent.setup()
    modelHook.defaultModel = makeModel()
    let fail!: (error: Error) => void
    const onSubmit = vi.fn().mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject
        })
    )
    const onOpenChange = vi.fn()
    const props = { kind: 'agent' as const, onOpenChange, onSubmit, onStartConversation: vi.fn() }
    const { rerender } = render(<ResourceCreateWizard {...props} open />)
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await user.click(screen.getByRole('button', { name: 'fill name' }))
    await user.click(screen.getByRole('button', { name: 'choose draft image' }))
    await walkToLastStep(user)
    const create = screen.getByRole('button', { name: CREATE })
    act(() => {
      fireEvent.click(create)
      fireEvent.click(create)
      fireEvent.click(screen.getByRole('button', { name: CANCEL }))
    })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onOpenChange).not.toHaveBeenCalled()
    await act(async () => fail(new Error('upload failed')))
    expect(screen.getByText('upload failed')).toBeInTheDocument()
    await user.click(create)
    expect(onSubmit).toHaveBeenCalledTimes(2)
    expect(onSubmit.mock.calls[1][0]).toMatchObject({ name: 'My Resource', avatarImage: new Uint8Array([7, 8, 9]) })
    rerender(<ResourceCreateWizard {...props} open={false} />)
    rerender(<ResourceCreateWizard {...props} open />)
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await user.click(screen.getByRole('button', { name: 'fill name' }))
    await walkToLastStep(user)
    await user.click(screen.getByRole('button', { name: CREATE }))
    expect(onSubmit.mock.calls[2][0]).not.toHaveProperty('avatarImage')
  })
  it('keeps a catalog prompt and default agent settings when creating from template metadata', async () => {
    const user = userEvent.setup()
    modelHook.defaultModel = makeModel()
    const onSubmit = vi.fn()
    render(
      <ResourceCreateWizard
        kind="agent"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={onSubmit}
        initialValues={{
          name: 'Product manager',
          avatar: '👨‍💼',
          description: 'Plan products',
          prompt: 'Keep this prompt\n{{language}}'
        }}
      />
    )
    await waitFor(() => expect(screen.getByRole('button', { name: NEXT })).toBeEnabled())
    await walkToLastStep(user)
    await user.click(screen.getByRole('button', { name: CREATE }))
    expect(onSubmit).toHaveBeenCalledWith({
      ...DEFAULT_AGENT_SETTINGS_PAYLOAD,
      name: 'Product manager',
      avatar: '👨‍💼',
      description: 'Plan products',
      prompt: 'Keep this prompt\n{{language}}',
      agentType: 'pi-durable',
      permissionMode: 'bypassPermissions',
      modelId: 'provider::default',
      skillIds: [],
      knowledgeBaseIds: [],
      mcpServerIds: [],
      enableWebSearch: false
    })
  })

  it.each(['assistant', 'agent'] as const)(
    'keeps the draft and the current step after <Activity> hide/show (%s kind)',
    async (kind) => {
      const user = userEvent.setup()
      modelHook.defaultModel = makeModel()
      const { rerender } = render(<ActivityHost kind={kind} visible />)
      await fillDraftToKnowledge(user, kind)
      expectDraft()

      await hideAndShow(rerender, { kind })

      expectDraft()
      await walkToLastStep(user)
      await user.click(screen.getByRole('button', { name: CREATE }))
      expect(onSubmitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Activity draft',
          description: 'Description preserved across tabs',
          prompt: draft.prompt.trim(),
          knowledgeBaseIds: ['knowledge-draft']
        })
      )
    }
  )

  it.each(['assistant', 'agent'] as const)(
    'reinitialises the wizard on a committed close and reopen of the same instance (%s kind)',
    async (kind) => {
      const user = userEvent.setup()
      modelHook.defaultModel = makeModel()
      const { rerender } = render(<ActivityHost kind={kind} visible />)
      if (kind === 'agent') {
        await user.click(screen.getByRole('button', { name: 'switch to claude-code' }))
        await user.click(screen.getByRole('button', { name: 'use plan mode' }))
      }
      await fillDraftToKnowledge(user, kind)
      await hideAndShow(rerender, { kind })
      expectDraft()

      await user.click(screen.getByRole('button', { name: CANCEL }))
      await user.click(screen.getByRole('button', { name: 'common.discard_changes' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      await user.click(screen.getByRole('button', { name: 'reopen wizard' }))

      expectDefaults(kind)
    }
  )

  it.each(['assistant', 'agent'] as const)(
    "resets to the new kind's defaults when the resource kind changes while open (%s kind)",
    async (kind) => {
      const user = userEvent.setup()
      modelHook.defaultModel = makeModel()
      const { rerender } = render(<ActivityHost kind={kind} visible />)
      await fillDraftToKnowledge(user, kind)
      expectDraft()
      const nextKind = kind === 'agent' ? 'assistant' : 'agent'

      rerender(<ActivityHost kind={nextKind} visible />)

      expectDefaults(nextKind)
    }
  )

  it('keeps the draft when initialName changes while open and uses the newest seed on the next open', async () => {
    const user = userEvent.setup()
    modelHook.defaultModel = makeModel()
    const { rerender } = render(<ActivityHost kind="assistant" initialName="First seed" visible />)
    expectDefaults('assistant', 'First seed')
    await fillDraftToKnowledge(user, 'assistant')
    await hideAndShow(rerender, { kind: 'assistant', initialName: 'First seed' })
    expectDraft()

    rerender(<ActivityHost kind="assistant" initialName="Newest seed" visible />)

    expectDraft()
    await user.click(screen.getByRole('button', { name: CANCEL }))
    await user.click(screen.getByRole('button', { name: 'common.discard_changes' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'reopen wizard' }))
    expectDefaults('assistant', 'Newest seed')
  })

  it('prefills the model from the default model when the wizard opens', async () => {
    modelHook.defaultModel = makeModel()

    render(
      <ResourceCreateWizard
        kind="assistant"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={vi.fn()}
      />
    )

    expect(await screen.findByTestId('model-id')).toHaveTextContent('provider::default')
  })

  it('waits for the requested model to become selectable instead of substituting the global default', async () => {
    modelHook.defaultModel = makeModel()
    const local = makeModel('provider::local')
    const wizard = () => (
      <ResourceCreateWizard kind="agent" open initialModelId={local.id} onOpenChange={vi.fn()} onSubmit={vi.fn()} />
    )
    const view = render(wizard())
    expect(await screen.findByTestId('model-id')).toHaveTextContent('empty')
    modelHook.extraModels = [local]
    view.rerender(wizard())
    await waitFor(() => expect(screen.getByTestId('model-id')).toHaveTextContent(local.id))
  })

  it('does not prefill a disabled default model', async () => {
    modelHook.defaultModel = { ...makeModel(), isEnabled: false }

    render(
      <ResourceCreateWizard
        kind="assistant"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={vi.fn()}
      />
    )

    expect(await screen.findByTestId('model-id')).toHaveTextContent('empty')
  })

  it('submits the default model when the user does not choose another model', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    modelHook.defaultModel = makeModel()
    render(
      <ResourceCreateWizard
        kind="assistant"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={onSubmit}
      />
    )

    expect(await screen.findByTestId('model-id')).toHaveTextContent('provider::default')
    await user.click(screen.getByRole('button', { name: 'fill name' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    expect(screen.getByRole('button', { name: NEXT })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: CREATE }))

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'My Resource', modelId: 'provider::default' })
    )
  })

  it('seeds the name from initialName so a caller-supplied name clears the first step', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    modelHook.defaultModel = makeModel()

    render(
      <ResourceCreateWizard
        kind="assistant"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={onSubmit}
        initialName="测试助手"
      />
    )

    expect(await screen.findByTestId('name')).toHaveTextContent('测试助手')
    // Name + default model are both set, so the first step is already cleared.
    await user.click(screen.getByRole('button', { name: MANUAL }))
    expect(screen.getByRole('button', { name: NEXT })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: CREATE }))

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ name: '测试助手' }))
  })

  it('does not prefill a default model rejected by the wizard model filter', async () => {
    modelHook.defaultModel = makeModel()

    render(
      <ResourceCreateWizard
        kind="assistant"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={vi.fn()}
        modelFilter={() => false}
      />
    )

    expect(await screen.findByTestId('model-id')).toHaveTextContent('empty')
  })

  it('removes an auto-selected default model if the model filter later excludes it', async () => {
    const user = userEvent.setup()
    modelHook.defaultModel = makeModel()
    let defaultModelAllowed = true
    modelHook.agentModelFilter.mockImplementation(() => defaultModelAllowed)
    const props = {
      kind: 'agent' as const,
      open: true,
      onOpenChange: vi.fn(),
      onSubmit: vi.fn(),
      onStartConversation: vi.fn()
    }
    const { rerender } = render(<ResourceCreateWizard {...props} />)

    expect(await screen.findByTestId('model-id')).toHaveTextContent('provider::default')
    await user.click(screen.getByRole('button', { name: 'fill name' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    expect(screen.getByRole('button', { name: NEXT })).toBeEnabled()

    defaultModelAllowed = false
    rerender(<ResourceCreateWizard {...props} />)

    expect(await screen.findByTestId('model-id')).toHaveTextContent('empty')
    expect(screen.getByRole('button', { name: NEXT })).toBeDisabled()
  })

  it('does not prefill, and retracts, a default model the selector would not offer', async () => {
    modelHook.defaultModel = makeModel()
    modelHook.unavailableModelIds.add(modelHook.defaultModel.id)
    const props = {
      kind: 'agent' as const,
      open: true,
      onOpenChange: vi.fn(),
      onSubmit: vi.fn(),
      onStartConversation: vi.fn()
    }
    const { rerender } = render(<ResourceCreateWizard {...props} />)

    expect(await screen.findByTestId('model-id')).toHaveTextContent('empty')

    modelHook.unavailableModelIds.clear()
    rerender(<ResourceCreateWizard {...props} />)
    expect(await screen.findByTestId('model-id')).toHaveTextContent('provider::default')

    modelHook.unavailableModelIds.add(modelHook.defaultModel.id)
    rerender(<ResourceCreateWizard {...props} />)
    expect(await screen.findByTestId('model-id')).toHaveTextContent('empty')
  })

  it('gates Next on a valid name + model, then walks assistant steps to a mapped submit', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    render(
      <ResourceCreateWizard
        kind="assistant"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={onSubmit}
      />
    )

    // Step 1: Next is blocked until name + model are set.
    await user.click(screen.getByRole('button', { name: MANUAL }))
    expect(screen.getByRole('button', { name: NEXT })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'fill basic' }))
    expect(screen.getByRole('button', { name: NEXT })).toBeEnabled()

    // Step 1 → 2 (System Prompt)
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: 'fill system prompt' }))

    // Review MCP defaults before continuing to knowledge.
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    expect(screen.getByTestId('knowledge-step')).toBeInTheDocument()

    // Final create → mapped payload
    await user.click(screen.getByRole('button', { name: CREATE }))
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'My Resource', modelId: 'provider::model', prompt: 'be helpful' })
    )
  })

  it('surfaces the actionable submit error and leaves the dialog closable after failure', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const onSubmit = vi.fn().mockRejectedValue(new Error('Selected skill no longer exists'))

    render(
      <ResourceCreateWizard
        kind="assistant"
        open
        onOpenChange={onOpenChange}
        onStartConversation={vi.fn()}
        onSubmit={onSubmit}
      />
    )

    await user.click(screen.getByRole('button', { name: 'fill basic' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: CREATE }))

    expect(await screen.findByText('Selected skill no longer exists')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'library.config.dialogs.create.assistant_title' })).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: CANCEL }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it.each(['pi-durable', 'claude-code'] as const)('submits the selected %s agent runtime', async (runtime) => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    render(
      <ResourceCreateWizard
        kind="agent"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={onSubmit}
      />
    )

    if (runtime !== 'pi-durable') {
      await user.click(screen.getByRole('button', { name: `switch to ${runtime}` }))
    }
    await user.click(screen.getByRole('button', { name: 'fill basic' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await walkToLastStep(user)
    await user.click(screen.getByRole('button', { name: CREATE }))

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ agentType: runtime, permissionMode: 'bypassPermissions' })
    )
  })

  it('restores a mode the engine offered before a switch away and back', async () => {
    const user = userEvent.setup()
    render(
      <ResourceCreateWizard kind="agent" open onOpenChange={vi.fn()} onStartConversation={vi.fn()} onSubmit={vi.fn()} />
    )

    // `plan` is offered by claude-code and not by pi-durable, so switching engines rewrites the value the way the
    // production selector does. Coming back must restore it instead of keeping the rewritten mode.
    await user.click(screen.getByRole('button', { name: 'switch to claude-code' }))
    await user.click(screen.getByRole('button', { name: 'use plan mode' }))
    await user.click(screen.getByRole('button', { name: 'switch to pi-durable' }))
    expect(screen.getByTestId('permission-mode')).not.toHaveTextContent('plan')

    await user.click(screen.getByRole('button', { name: 'switch to claude-code' }))
    expect(screen.getByTestId('permission-mode')).toHaveTextContent('plan')
  })

  it('restores Pi Durable and its permission default after canceling and reopening', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    const onOpenChange = vi.fn()
    const props = { kind: 'agent' as const, onOpenChange, onSubmit, onStartConversation: vi.fn() }
    const view = render(<ResourceCreateWizard {...props} open />)

    await user.click(screen.getByRole('button', { name: 'switch to claude-code' }))
    await user.click(screen.getByRole('button', { name: 'use plan mode' }))
    fireEvent.click(dialogCloseButton())
    expect(onOpenChange).toHaveBeenCalledWith(false)
    view.rerender(<ResourceCreateWizard {...props} open={false} />)
    view.rerender(<ResourceCreateWizard {...props} open />)

    await user.click(screen.getByRole('button', { name: 'fill basic' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await walkToLastStep(user)
    await user.click(screen.getByRole('button', { name: CREATE }))

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ agentType: 'pi-durable', permissionMode: 'bypassPermissions' })
    )
  })

  it('does not render an invalid step when a closed agent wizard falls back to assistant kind', async () => {
    const user = userEvent.setup()
    const props = { open: true, onOpenChange: vi.fn(), onSubmit: vi.fn(), onStartConversation: vi.fn() }
    const { rerender } = render(<ResourceCreateWizard {...props} kind="agent" />)

    await user.click(screen.getByRole('button', { name: 'fill basic' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    expect(screen.getByTestId('knowledge-step')).toBeInTheDocument()

    expect(() => rerender(<ResourceCreateWizard {...props} kind="assistant" open={false} />)).not.toThrow()
  })

  it('does not prefill the default model for agent kind when rejected by the model filter', async () => {
    modelHook.defaultModel = makeModel()
    modelHook.agentModelFilter.mockReturnValue(false)

    render(
      <ResourceCreateWizard kind="agent" open onOpenChange={vi.fn()} onStartConversation={vi.fn()} onSubmit={vi.fn()} />
    )

    expect(await screen.findByTestId('model-id')).toHaveTextContent('empty')
  })

  it('prefills the default model for agent kind when accepted by the model filter', async () => {
    modelHook.defaultModel = makeModel()

    render(
      <ResourceCreateWizard kind="agent" open onOpenChange={vi.fn()} onStartConversation={vi.fn()} onSubmit={vi.fn()} />
    )

    expect(await screen.findByTestId('model-id')).toHaveTextContent('provider::default')
  })

  it('does not prefill a default model when its provider is disabled', async () => {
    modelHook.defaultModel = makeModel()
    modelHook.defaultProvider = { id: 'provider', name: 'Provider', isEnabled: false } as Provider

    render(
      <ResourceCreateWizard kind="agent" open onOpenChange={vi.fn()} onStartConversation={vi.fn()} onSubmit={vi.fn()} />
    )

    expect(await screen.findByTestId('model-id')).toHaveTextContent('empty')
  })

  it.each(['pi-durable', 'claude-code'] as const)(
    'reselects a compatible default model after switching an agent to the %s runtime',
    async (agentType) => {
      const user = userEvent.setup()
      modelHook.defaultModel = makeModel()
      modelHook.defaultProvider = { id: 'provider', name: 'Provider', isEnabled: true } as Provider
      modelHook.agentModelFilter.mockImplementation(
        (agentType, _model, provider) => agentType === 'claude-code' || Boolean(provider)
      )

      render(
        <ResourceCreateWizard
          kind="agent"
          open
          onOpenChange={vi.fn()}
          onStartConversation={vi.fn()}
          onSubmit={vi.fn()}
        />
      )

      expect(await screen.findByTestId('model-id')).toHaveTextContent('provider::default')
      if (agentType === 'pi-durable') {
        await user.click(screen.getByRole('button', { name: 'switch to claude-code' }))
      }
      await user.click(screen.getByRole('button', { name: `switch to ${agentType}` }))

      await waitFor(() => expect(screen.getByTestId('model-id')).toHaveTextContent('provider::default'))
    }
  )
})

describe('ResourceCreateWizard agent steps', () => {
  const WRITE_TOOL = 'agent.tools.builtin.write.label'
  const railLabels = () =>
    Array.from(screen.getByRole('button', { name: BASIC }).closest('ol')!.querySelectorAll('li'), (item) =>
      item.textContent?.replace(/^\d+/, '')
    )

  async function startManual(user: ReturnType<typeof userEvent.setup>, kind: ResourceCreateWizardKind = 'agent') {
    const onSubmit = vi.fn().mockResolvedValue('created-1')
    render(
      <ResourceCreateWizard kind={kind} open onOpenChange={vi.fn()} onStartConversation={vi.fn()} onSubmit={onSubmit} />
    )
    await user.click(screen.getByRole('button', { name: 'fill basic' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    return onSubmit
  }

  /** The command the caller would send for the submitted values. */
  const submittedCommand = (onSubmit: ReturnType<typeof vi.fn>) => buildCreateAgentCommand(onSubmit.mock.calls[0][0])

  it('keeps the Assistant on basic, System Prompt, MCP review and knowledge', async () => {
    await startManual(userEvent.setup(), 'assistant')

    expect(railLabels()).toEqual([
      'library.config.dialogs.create.step.basic',
      PROMPT_ROW,
      'settings.mcp.title',
      'library.config.dialogs.create.step.knowledge'
    ])
  })

  it('waits for a selected featured MCP install and saves its installed ID', async () => {
    const user = userEvent.setup()
    const { promise, resolve } = Promise.withResolvers<McpServer>()
    manualMcp.install.mockReturnValueOnce(promise)
    const onSubmit = await startManual(user)

    for (let i = 0; i < 4; i++) await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: 'select MCP server' }))
    await user.click(screen.getByRole('button', { name: 'install featured MCP' }))
    expect(screen.getByRole('button', { name: NEXT })).toBeDisabled()

    await act(async () => resolve({ id: 'mcp-fetch-installed', name: '@cherry/fetch', isActive: true }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: CREATE }))

    await waitFor(() => expect(submittedCommand(onSubmit).mcps).toEqual(['mcp-github', 'mcp-fetch-installed']))
  })

  it('walks an Agent through seven steps and sends what each one set', async () => {
    const user = userEvent.setup()
    const onSubmit = await startManual(user)

    expect(railLabels()).toEqual([
      'library.config.dialogs.create.step.basic',
      'library.config.dialogs.edit.tools_tab',
      'library.config.dialogs.create.step.capability',
      'library.config.dialogs.create.step.knowledge',
      MCP_ROW,
      'settings.channels.title',
      'library.config.dialogs.edit.advanced_tab'
    ])
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('switch', { name: WRITE_TOOL }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: 'select skill' }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: 'select knowledge base' }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: 'select MCP server' }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    // The prompt list and its runtime blocks read as one titled System Prompt setting.
    expect(screen.getByRole('heading', { name: /^library\.config\.prompt\.label/ })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: AGENT_PROMPT_ROW }))
    // The prompt page has its own back title; the group title above it would stack a second one.
    expect(screen.queryByRole('heading', { name: /^library\.config\.prompt\.label/ })).not.toBeInTheDocument()
    await user.clear(screen.getByRole('textbox', { name: AGENT_PROMPT }))
    await user.type(screen.getByRole('textbox', { name: AGENT_PROMPT }), 'Review carefully')
    await user.click(screen.getByRole('button', { name: 'reply in Japanese' }))
    await user.type(screen.getByRole('textbox', { name: /env_vars\.label/ }), 'API_KEY=secret{Enter}REGION=eu')
    await user.click(screen.getByRole('button', { name: CREATE }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(submittedCommand(onSubmit)).toMatchObject({
      type: 'pi-durable',
      instructions: 'Review carefully',
      disabledTools: ['write'],
      skillIds: ['skill-review'],
      knowledgeBaseIds: ['knowledge-draft'],
      mcps: ['mcp-github'],
      configuration: {
        language: '日本語',
        env_vars: { API_KEY: 'secret', REGION: 'eu' }
      }
    })
  })

  it('creates the Agent with a tool switched off in disabledTools, and drops one switched back on', async () => {
    const user = userEvent.setup()
    const onSubmit = await startManual(user)

    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('switch', { name: WRITE_TOOL }))
    await user.click(screen.getByRole('switch', { name: 'agent.tools.builtin.read.label' }))
    await user.click(screen.getByRole('switch', { name: 'agent.tools.builtin.read.label' }))
    await walkToLastStep(user)
    await user.click(screen.getByRole('button', { name: CREATE }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(submittedCommand(onSubmit).disabledTools).toEqual(['write'])
  })

  it('adds no language or env vars to the configuration when the advanced step is left alone', async () => {
    const user = userEvent.setup()
    const onSubmit = await startManual(user)

    await walkToLastStep(user)
    await user.click(screen.getByRole('button', { name: CREATE }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const command = submittedCommand(onSubmit)
    expect(command.configuration).toEqual({
      avatar: expect.stringMatching(/^cherry-ip:/),
      permission_mode: 'bypassPermissions'
    })
    expect(command.configuration?.avatar).not.toBe('cherry-ip:sprout')
    expect(command).not.toHaveProperty('disabledTools')
    expect(command).not.toHaveProperty('mcps')
    expect(command).not.toHaveProperty('channels')
  })

  describe('channels', () => {
    const ADD_CHANNEL = 'library.config.dialogs.create.channels.add'
    const TELEGRAM = 'agent.channels.telegram.title'
    const WECHAT = 'agent.channels.wechat.title'
    const DONE = 'library.config.dialogs.create.channels.done'

    async function openChannelsStep(user: ReturnType<typeof userEvent.setup>) {
      const onSubmit = await startManual(user)
      while (!screen.queryByRole('button', { name: ADD_CHANNEL })) {
        await user.click(screen.getByRole('button', { name: NEXT }))
      }
      return onSubmit
    }
    async function addChannel(user: ReturnType<typeof userEvent.setup>, platform: string) {
      // The shared UI mock renders menu items as always-visible buttons.
      await user.click(screen.getByRole('button', { name: platform }))
    }

    it('adds, edits and removes channel drafts, and creates the Agent with the ones left', async () => {
      const user = userEvent.setup()
      const onSubmit = await openChannelsStep(user)

      await addChannel(user, TELEGRAM)
      await user.type(screen.getByPlaceholderText('agent.channels.telegram.botTokenPlaceholder'), ' 123:abc ')
      const name = screen.getByDisplayValue(TELEGRAM)
      await user.clear(name)
      await user.type(name, 'Ops bot')
      await user.click(screen.getByRole('button', { name: DONE }))
      await user.click(screen.getByRole('switch', { name: 'common.enabled Ops bot' }))

      await addChannel(user, WECHAT)
      await user.click(screen.getByRole('button', { name: DONE }))
      await user.click(screen.getByRole('button', { name: `common.delete ${WECHAT}` }))
      expect(screen.queryByRole('button', { name: `common.edit ${WECHAT}` })).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'common.edit Ops bot' }))
      await user.type(screen.getByPlaceholderText('agent.channels.telegram.chatIdsPlaceholder'), '42, 43')
      await user.click(screen.getByRole('button', { name: DONE }))

      await walkToLastStep(user)
      await user.click(screen.getByRole('button', { name: CREATE }))

      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
      expect(submittedCommand(onSubmit).channels).toEqual([
        {
          type: 'telegram',
          name: 'Ops bot',
          isActive: true,
          permissionMode: null,
          config: { bot_token: '123:abc', allowed_chat_ids: ['42', '43'] }
        }
      ])
    })

    it('blocks Next until a channel switched on has its credentials', async () => {
      const user = userEvent.setup()
      await openChannelsStep(user)

      await addChannel(user, TELEGRAM)
      await user.click(screen.getByRole('button', { name: DONE }))
      await user.click(screen.getByRole('switch', { name: `common.enabled ${TELEGRAM}` }))

      expect(screen.getByRole('alert')).toHaveTextContent('library.config.dialogs.create.channels.invalid')
      expect(screen.getByRole('button', { name: NEXT })).toBeDisabled()

      await user.click(screen.getByRole('button', { name: `common.edit ${TELEGRAM}` }))
      await user.type(screen.getByPlaceholderText('agent.channels.telegram.botTokenPlaceholder'), '123:abc')
      await user.click(screen.getByRole('button', { name: DONE }))

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: NEXT })).toBeEnabled()
    })

    it.each([
      ['wecom', 'botId', 'secret'],
      ['dingtalk', 'clientId', 'clientSecret']
    ])('blocks duplicate active %s credentials and accepts the pair when one is disabled', async (type, id, secret) => {
      const user = userEvent.setup()
      await openChannelsStep(user)
      const platform = `agent.channels.${type}.title`

      for (const name of [platform, `${platform} 2`]) {
        await addChannel(user, platform)
        await user.type(screen.getByLabelText(`agent.channels.${type}.${id}`), 'shared-id')
        await user.type(screen.getByLabelText(`agent.channels.${type}.${secret}`), 'credential')
        if (type === 'dingtalk') {
          await user.type(screen.getByLabelText('agent.channels.dingtalk.robotCode'), 'robot')
        }
        await user.click(screen.getByRole('button', { name: DONE }))
        await user.click(screen.getByRole('switch', { name: `common.enabled ${name}` }))
      }

      expect(screen.getByRole('button', { name: NEXT })).toBeDisabled()
      await user.click(screen.getByRole('switch', { name: `common.enabled ${platform} 2` }))
      expect(screen.getByRole('button', { name: NEXT })).toBeEnabled()
    })

    it('keeps a WeChat draft off and pending its QR login, which needs the Agent to exist', async () => {
      const user = userEvent.setup()
      await openChannelsStep(user)

      await addChannel(user, WECHAT)
      expect(screen.getByText('agent.channels.qrAfterCreate')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: DONE }))

      expect(screen.getByRole('switch', { name: `common.enabled ${WECHAT}` })).toBeDisabled()
      expect(screen.getByText('library.config.dialogs.create.channels.qr_pending')).toBeInTheDocument()
    })
  })
})

describe('ResourceCreateWizard auto create', () => {
  const generated = {
    name: 'PR Reviewer',
    emoji: '🔍',
    description: 'Reviews pull requests',
    prompt: 'You review pull requests.',
    knowledgeBaseIds: ['kb-docs'],
    mcpServerIds: ['mcp-github'],
    skillIds: ['skill-review'],
    enableWebSearch: false
  }

  async function describePurpose(user: ReturnType<typeof userEvent.setup>, purpose = 'Review my GitHub PRs') {
    await user.type(screen.getByRole('textbox', { name: 'draft description' }), purpose)
  }

  /** Auto create needs a name; the purpose is optional. A name the test already typed is kept. */
  async function describeEntry(user: ReturnType<typeof userEvent.setup>, purpose = 'Review my GitHub PRs') {
    const name = screen.getByRole('textbox', { name: 'draft name' })
    if (!(name as HTMLInputElement).value) await user.type(name, 'PR Reviewer')
    if (purpose) await describePurpose(user, purpose)
  }

  beforeEach(() => {
    // Generation needs a default model; keeping it out of the selector leaves the model field to each test.
    modelHook.defaultModel = makeModel()
    modelHook.unavailableModelIds.add('provider::default')
    autoConfigure.installFeaturedMcpServers.mockImplementation(async (ids) => ids)
  })

  it.each(['assistant', 'agent'] as const)(
    'opens on the entry and enables Auto create once name and model are set, without a purpose (%s kind)',
    async (kind) => {
      const user = userEvent.setup()
      render(
        <ResourceCreateWizard
          kind={kind}
          open
          onOpenChange={vi.fn()}
          onStartConversation={vi.fn()}
          onSubmit={vi.fn()}
        />
      )

      expect(screen.getByRole('button', { name: MANUAL })).toBeEnabled()
      expect(screen.queryByRole('button', { name: BASIC })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: AUTO })).toBeDisabled()

      await describePurpose(user)
      await user.click(screen.getByRole('button', { name: 'fill model' }))
      expect(screen.getByRole('button', { name: AUTO })).toBeDisabled()

      await user.clear(screen.getByRole('textbox', { name: 'draft description' }))
      await user.type(screen.getByRole('textbox', { name: 'draft name' }), 'PR Reviewer')
      expect(screen.getByRole('button', { name: AUTO })).toBeEnabled()
    }
  )

  it('starts a new assistant with the 💬 avatar', () => {
    render(
      <ResourceCreateWizard
        kind="assistant"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={vi.fn()}
      />
    )

    expect(screen.getByTestId('draft-avatar')).toHaveTextContent('💬')
  })

  it('gives each opened Agent wizard one random avatar that re-renders keep until it reopens', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const first = pickRandomCherryIpAvatar()
    const wizard = (open: boolean) => (
      <ResourceCreateWizard kind="agent" open={open} onOpenChange={vi.fn()} onSubmit={vi.fn()} />
    )
    const { rerender } = render(wizard(true))
    expect(screen.getByTestId('draft-avatar')).toHaveTextContent(first)
    expect(screen.getByTestId('fallback-avatar')).toHaveTextContent(first)

    random.mockReturnValue(0.1)
    const second = pickRandomCherryIpAvatar()
    rerender(wizard(true))
    expect(screen.getByTestId('draft-avatar')).toHaveTextContent(first)
    expect(screen.getByTestId('fallback-avatar')).toHaveTextContent(first)

    rerender(wizard(false))
    rerender(wizard(true))
    await waitFor(() => expect(screen.getByTestId('draft-avatar')).toHaveTextContent(second))
    expect(screen.getByTestId('fallback-avatar')).toHaveTextContent(second)
    expect(second).not.toBe(first)
    random.mockRestore()
  })

  it('keeps Auto create disabled until the installed catalogs have loaded', async () => {
    const user = userEvent.setup()
    autoConfigure.ready = false
    render(
      <ResourceCreateWizard kind="agent" open onOpenChange={vi.fn()} onStartConversation={vi.fn()} onSubmit={vi.fn()} />
    )

    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))

    expect(screen.getByRole('button', { name: AUTO })).toBeDisabled()
  })

  it('carries avatar, name, model and purpose into the first manual step', async () => {
    const user = userEvent.setup()
    render(
      <ResourceCreateWizard kind="agent" open onOpenChange={vi.fn()} onStartConversation={vi.fn()} onSubmit={vi.fn()} />
    )

    await user.click(screen.getByRole('button', { name: 'pick avatar' }))
    await user.type(screen.getByRole('textbox', { name: 'draft name' }), 'Reviewer')
    await describePurpose(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))

    expect(screen.getByRole('button', { name: BASIC })).toHaveAttribute('aria-current', 'step')
    expect(screen.getByTestId('draft-avatar')).toHaveTextContent('🦊')
    expect(screen.getByRole('textbox', { name: 'draft name' })).toHaveValue('Reviewer')
    expect(screen.getByRole('textbox', { name: 'draft description' })).toHaveValue('Review my GitHub PRs')
    expect(screen.getByTestId('model-id')).toHaveTextContent('provider::model')
  })

  it.each([
    ['agent', 'Review my GitHub PRs'],
    ['assistant', '']
  ] as const)('prefills the %s prompt from the purpose on Manual create only for Agents', async (kind, prompt) => {
    const user = userEvent.setup()
    render(
      <ResourceCreateWizard kind={kind} open onOpenChange={vi.fn()} onStartConversation={vi.fn()} onSubmit={vi.fn()} />
    )

    await describePurpose(user)
    await user.click(screen.getByRole('button', { name: MANUAL }))

    expect(screen.getByTestId('draft-prompt').textContent).toBe(prompt)
  })

  it('creates an agent once with the generated configuration', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    autoConfigure.generate.mockResolvedValue(generated)
    render(
      <ResourceCreateWizard
        kind="agent"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={onSubmit}
      />
    )

    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(autoConfigure.generate.mock.calls[0][0]).toMatchObject({
      purpose: 'Review my GitHub PRs',
      name: 'PR Reviewer'
    })
    expect(onSubmit).toHaveBeenCalledWith({
      ...DEFAULT_AGENT_SETTINGS_PAYLOAD,
      avatar: '🔍',
      agentType: 'pi-durable',
      permissionMode: 'bypassPermissions',
      name: 'PR Reviewer',
      modelId: 'provider::model',
      description: 'Reviews pull requests',
      prompt: 'You review pull requests.',
      knowledgeBaseIds: ['kb-docs'],
      skillIds: ['skill-review'],
      mcpServerIds: ['mcp-github'],
      enableWebSearch: false
    })
  })

  it('keeps an explicitly selected default preset when auto create suggests another avatar', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    autoConfigure.generate.mockResolvedValue(generated)
    render(<ResourceCreateWizard kind="agent" open onOpenChange={vi.fn()} onSubmit={onSubmit} />)

    await user.click(screen.getByRole('button', { name: 'fill basic' }))
    await user.click(screen.getByRole('button', { name: 'pick sprout' }))
    await user.click(screen.getByRole('button', { name: AUTO }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ avatar: 'cherry-ip:sprout' })))
  })

  it('keeps a name the user typed and an avatar they picked over the generated ones', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    autoConfigure.generate.mockResolvedValue(generated)
    render(
      <ResourceCreateWizard
        kind="assistant"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={onSubmit}
      />
    )

    await user.type(screen.getByRole('textbox', { name: 'draft name' }), 'My Reviewer')
    await user.click(screen.getByRole('button', { name: 'pick avatar' }))
    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ name: 'My Reviewer', avatar: '🦊' }))
  })

  it.each([
    [
      'an unusable reply',
      () => autoConfigure.generate.mockResolvedValue(null),
      'library.config.dialogs.create.auto.failed'
    ],
    [
      'a generation error',
      () => autoConfigure.generate.mockRejectedValue(new Error('Provider is down')),
      'Provider is down'
    ]
  ])('shows an error, creates nothing and keeps Manual create after %s', async (_case, arrange, message) => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    arrange()
    render(
      <ResourceCreateWizard
        kind="agent"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={onSubmit}
      />
    )

    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))

    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: MANUAL }))
    expect(screen.getByRole('button', { name: BASIC })).toHaveAttribute('aria-current', 'step')
  })

  it('asks for a default model instead of generating when none is set', async () => {
    const user = userEvent.setup()
    modelHook.defaultModel = undefined
    render(
      <ResourceCreateWizard
        kind="assistant"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={vi.fn()}
      />
    )

    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))

    expect(await screen.findByRole('alert')).toHaveTextContent('library.config.prompt.no_default_model')
    expect(autoConfigure.generate).not.toHaveBeenCalled()
  })

  it('keeps what the user entered when the generated create fails, so Manual create adds no hidden tools', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockRejectedValueOnce(new Error('Network down')).mockResolvedValue(undefined)
    autoConfigure.generate.mockResolvedValue({ ...generated, enableWebSearch: true })
    render(
      <ResourceCreateWizard
        kind="assistant"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={onSubmit}
      />
    )

    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Network down')
    expect(screen.getByRole('textbox', { name: 'draft name' })).toHaveValue('PR Reviewer')
    expect(screen.getByRole('textbox', { name: 'draft description' })).toHaveValue('Review my GitHub PRs')

    await user.click(screen.getByRole('button', { name: MANUAL }))
    await user.click(screen.getByRole('button', { name: 'fill name' }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: CREATE }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: 'My Resource',
        description: 'Review my GitHub PRs',
        prompt: '',
        knowledgeBaseIds: [],
        enableWebSearch: false
      })
    )
    expect(onSubmit.mock.calls.at(-1)![0]).not.toHaveProperty('mcpServerIds')
  })

  it('installs a picked featured MCP server before creating, and sends its new server ID', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    autoConfigure.generate.mockResolvedValue({ ...generated, mcpServerIds: ['mcp-github', 'preset:fetch'] })
    autoConfigure.installFeaturedMcpServers.mockImplementation(async (ids) => {
      expect(onSubmit).not.toHaveBeenCalled()
      return ids.map((id) => (id === 'preset:fetch' ? 'mcp-fetch-new' : id))
    })
    render(
      <ResourceCreateWizard
        kind="agent"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={onSubmit}
      />
    )

    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(autoConfigure.installFeaturedMcpServers).toHaveBeenCalledTimes(1)
    expect(onSubmit.mock.calls[0][0].mcpServerIds).toEqual(['mcp-github', 'mcp-fetch-new'])
  })

  it('creates nothing and keeps the entry when a featured MCP server fails to install', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    autoConfigure.generate.mockResolvedValue({ ...generated, mcpServerIds: ['preset:fetch'] })
    autoConfigure.installFeaturedMcpServers.mockRejectedValue(new Error('npm offline'))
    render(
      <ResourceCreateWizard
        kind="agent"
        open
        onOpenChange={vi.fn()}
        onStartConversation={vi.fn()}
        onSubmit={onSubmit}
      />
    )

    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))

    expect(await screen.findByRole('alert')).toHaveTextContent('npm offline')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'draft name' })).toHaveValue('PR Reviewer')
    expect(screen.getByRole('textbox', { name: 'draft description' })).toHaveValue('Review my GitHub PRs')
    expect(screen.getByRole('button', { name: MANUAL })).toBeEnabled()
  })

  it('cannot be closed once the generated resource is being created', async () => {
    const user = userEvent.setup()
    let finishCreate: (id: string) => void = () => {}
    const onSubmit = vi.fn(() => new Promise<string>((resolve) => (finishCreate = resolve)))
    const onOpenChange = vi.fn()
    autoConfigure.generate.mockResolvedValue(generated)
    render(
      <ResourceCreateWizard
        kind="agent"
        open
        onOpenChange={onOpenChange}
        onStartConversation={vi.fn()}
        onSubmit={onSubmit}
      />
    )

    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    fireEvent.click(dialogCloseButton())
    expect(onOpenChange).not.toHaveBeenCalled()
    await act(async () => finishCreate('agent-1'))
    fireEvent.click(dialogCloseButton())
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('returns to the entry at the deadline even if the provider finishes later', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue('agent-1')
    const pending = Promise.withResolvers<unknown>()
    autoConfigure.generate.mockReturnValue(pending.promise)
    render(<ResourceCreateWizard kind="agent" open onOpenChange={vi.fn()} onSubmit={onSubmit} />)

    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByRole('button', { name: AUTO }))
      await act(async () => vi.advanceTimersByTimeAsync(60_000))

      expect(screen.getByText('error.request_timeout')).toBeVisible()
      expect(screen.getByRole('button', { name: MANUAL })).toBeEnabled()
      await act(async () => pending.resolve(generated))
      expect(screen.getByRole('button', { name: MANUAL })).toBeEnabled()
      expect(onSubmit).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows the Agent by its name while generating and keeps the purpose as the subtitle', async () => {
    const user = userEvent.setup()
    autoConfigure.generate.mockReturnValue(new Promise(() => {}))
    render(
      <ResourceCreateWizard kind="agent" open onOpenChange={vi.fn()} onStartConversation={vi.fn()} onSubmit={vi.fn()} />
    )

    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))

    expect(screen.getByText('PR Reviewer')).toBeVisible()
    expect(screen.getByText('Review my GitHub PRs')).toBeVisible()
  })

  // Catches steps shown before the model reached them, or the streamed prompt and picks not reaching the view.
  it('reveals each step as the streamed reply reaches it, with the prompt and picks it produced', async () => {
    const user = userEvent.setup()
    let report: (progress: AutoConfigProgressView) => void = () => {}
    autoConfigure.generate.mockImplementation((input) => {
      report = input.onProgress ?? report
      return new Promise(() => {})
    })
    render(
      <ResourceCreateWizard kind="agent" open onOpenChange={vi.fn()} onStartConversation={vi.fn()} onSubmit={vi.fn()} />
    )
    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))
    const idle = { done: false, picks: [] }

    act(() => report({ prompt: '# Role\nYou review pull requests', promptDone: false, tools: idle, skills: idle }))
    expect(screen.getByText(`${RESULT}.working.prompt_active`)).toBeVisible()
    expect(await screen.findByText('You review pull requests', {}, { timeout: 2500 })).toBeVisible()
    expect(screen.queryByText(`${RESULT}.working.tools_active`)).not.toBeInTheDocument()

    act(() =>
      report({
        prompt: '# Role\nYou review pull requests.',
        promptDone: true,
        tools: { done: false, picks: ['GitHub'] },
        skills: idle
      })
    )
    expect(screen.getByText(`${RESULT}.working.prompt_done`)).toBeVisible()
    expect(screen.queryByText('You review pull requests.')).not.toBeInTheDocument()
    expect(screen.getByText(`${RESULT}.working.tools_active`)).toBeVisible()
    expect(screen.getByText('GitHub')).toBeVisible()
    expect(screen.queryByText(`${RESULT}.working.skills_active`)).not.toBeInTheDocument()

    act(() =>
      report({
        prompt: '# Role\nYou review pull requests.',
        promptDone: true,
        tools: { done: true, picks: ['GitHub', 'Ask Before Acting'] },
        skills: { done: false, picks: ['Code review'] }
      })
    )
    expect(screen.getByText(`${RESULT}.working.tools_done`)).toBeVisible()
    expect(screen.getByText(`${RESULT}.working.skills_active`)).toBeVisible()
    expect(screen.getByText('Code review')).toBeVisible()
  })

  it('lets the user cancel while generating and abandons the request', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    let signal: AbortSignal | undefined
    let finishGenerate: (value: unknown) => void = () => {}
    autoConfigure.generate.mockImplementation((input) => {
      signal = input.signal
      return new Promise((resolve) => (finishGenerate = resolve))
    })
    render(<ActivityHostWithSubmit onSubmit={onSubmit} />)

    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))
    expect(screen.getByRole('heading', { name: 'library.config.dialogs.create.result.working_title' })).toBeVisible()
    expect(screen.queryByRole('button', { name: MANUAL })).not.toBeInTheDocument()
    fireEvent.click(dialogCloseButton())
    await user.click(screen.getByRole('button', { name: 'common.discard_changes' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(signal?.aborted).toBe(true)
    // A reply that still arrives after the cancel must not create anything.
    await act(async () => finishGenerate(generated))
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('ends on the result page with the generated configuration resolved to names', async () => {
    const user = userEvent.setup()
    autoConfigure.generate.mockResolvedValue(generated)
    render(<ResultHost kind="agent" onSubmit={vi.fn().mockResolvedValue('agent-1')} />)

    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))

    expect(
      await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.agent_title' })
    ).toBeVisible()
    expect(screen.getByText('PR Reviewer')).toBeVisible()
    expect(screen.getByText('Reviews pull requests')).toBeVisible()
    expect(summaryValue(PROMPT_ROW)).toHaveTextContent('library.config.dialogs.create.result.prompt_generated')
    expect(summaryValue('common.model')).toHaveTextContent('Picked model')
    expect(summaryValue(PERMISSION_ROW)).toHaveTextContent(
      'agent.settings.tooling.permissionMode.bypassPermissions.title'
    )
    expect(summaryValue(SKILLS_ROW)).toHaveTextContent(`Builtin skill${LIST_SEPARATOR}Review skill`)
    expect(summaryValue(MCP_ROW)).toHaveTextContent('GitHub')
    expect(summaryValue(KNOWLEDGE_ROW)).toHaveTextContent('Docs')
  })

  it('summarises an Assistant with its web search state and no Agent-only rows', async () => {
    const user = userEvent.setup()
    autoConfigure.generate.mockResolvedValue({ ...generated, enableWebSearch: true, mcpServerIds: [] })
    render(<ResultHost kind="assistant" onSubmit={vi.fn().mockResolvedValue('assistant-1')} />)

    await describeEntry(user)
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))

    expect(
      await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.assistant_title' })
    ).toBeVisible()
    expect(summaryValue(TOOLS_ROW)).toHaveTextContent('library.config.dialogs.create.result.web_search')
    expect(summaryValue(MCP_ROW)).toHaveTextContent(`${RESULT}.empty.not_added`)
    expect(screen.queryByText(PERMISSION_ROW)).not.toBeInTheDocument()
    expect(screen.queryByText(SKILLS_ROW)).not.toBeInTheDocument()
  })

  it('allows auto-creating a local runtime agent without a picked model and summarizes the runtime', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue('local-auto-1')
    autoConfigure.generate.mockResolvedValue(generated)
    render(<ResultHost kind="agent" onSubmit={onSubmit} />)

    await user.click(screen.getByRole('button', { name: 'pick local codex' }))
    expect(screen.getByRole('button', { name: AUTO })).toBeEnabled()
    await describePurpose(user)
    await user.click(screen.getByRole('button', { name: AUTO }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(autoConfigure.generate.mock.calls[0][0]).toMatchObject({
      agentType: 'local',
      purpose: 'Review my GitHub PRs',
      name: 'My Local Codex'
    })
    expect(onSubmit).toHaveBeenCalledWith({
      ...DEFAULT_AGENT_SETTINGS_PAYLOAD,
      avatar: '🔍',
      agentType: 'local',
      permissionMode: 'bypassPermissions',
      name: 'My Local Codex',
      modelId: null,
      localRuntime: {
        providerId: 'prov-codex',
        presetId: 'codex',
        enabled: true
      },
      description: 'Reviews pull requests',
      prompt: 'You review pull requests.',
      knowledgeBaseIds: ['kb-docs'],
      skillIds: ['skill-review'],
      mcpServerIds: ['mcp-github'],
      enableWebSearch: false
    })
    expect(
      await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.agent_title' })
    ).toBeVisible()
    expect(summaryValue('library.config.dialogs.create.runtime.label')).toHaveTextContent('Codex')
    expect(summaryValue(SKILLS_ROW)).toHaveTextContent(/^Review skill$/)
    expect(screen.queryByText('common.model')).not.toBeInTheDocument()
  })
})

describe('ResourceCreateWizard result page', () => {
  async function createManually(user: ReturnType<typeof userEvent.setup>) {
    await user.type(screen.getByRole('textbox', { name: 'draft description' }), 'Review my GitHub PRs')
    await user.click(screen.getByRole('button', { name: 'fill basic' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await walkToLastStep(user)
    await user.click(screen.getByRole('button', { name: CREATE }))
  }

  it('ends a manual create on the result page with what was configured', async () => {
    const user = userEvent.setup()
    render(<ResultHost kind="agent" onSubmit={vi.fn().mockResolvedValue('agent-1')} />)

    await createManually(user)

    expect(
      await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.agent_title' })
    ).toBeVisible()
    expect(screen.getByText('My Resource')).toBeVisible()
    // Manual create seeds an Agent's prompt from the purpose, so it counts as filled, not generated.
    expect(summaryValue(PROMPT_ROW)).toHaveTextContent('library.config.dialogs.create.result.prompt_filled')
    expect(summaryValue('common.model')).toHaveTextContent('Picked model')
    expect(summaryValue(PERMISSION_ROW)).toHaveTextContent(
      'agent.settings.tooling.permissionMode.bypassPermissions.title'
    )
    expect(summaryValue(TOOLS_ROW)?.textContent).toMatch(/tools_enabled:(\d+)\/\1$/)
    expect(summaryValue(SKILLS_ROW)).toHaveTextContent(/^Builtin skill$/)
    expect(summaryValue(MCP_ROW)).toHaveTextContent(`${RESULT}.empty.not_bound`)
    expect(summaryValue(KNOWLEDGE_ROW)).toHaveTextContent(`${RESULT}.empty.not_linked`)
    expect(summaryValue('settings.channels.title')).toHaveTextContent(`${RESULT}.empty.not_connected`)
  })

  it("lists the Agent's channels and starts a pending QR login from the result page", async () => {
    MockUseDataApiUtils.mockQueryResult('/agent-channels', {
      data: [
        { id: 'ch-wechat', type: 'wechat', name: 'WeChat bot', isActive: false, config: { token_path: '' } },
        { id: 'ch-telegram', type: 'telegram', name: 'Ops bot', isActive: true, config: { bot_token: 't' } }
      ] as never
    })
    const request = vi.mocked(window.api.ipcApi.request)
    request.mockResolvedValue({ ok: true, data: undefined })
    const user = userEvent.setup()
    render(<ResultHost kind="agent" onSubmit={vi.fn().mockResolvedValue('agent-1')} />)

    await createManually(user)

    const channels = await waitFor(() => summaryValue('settings.channels.title')!)
    expect(channels).toHaveTextContent(`WeChat bot${RESULT}.qr_pending${RESULT}.qr_login${LIST_SEPARATOR}Ops bot`)
    await user.click(screen.getByRole('button', { name: `${RESULT}.qr_login` }))
    expect(request).toHaveBeenCalledWith('channel.qr_login.begin', {
      channelId: 'ch-wechat',
      requestId: expect.any(String)
    })
    const attempt = request.mock.calls.find(([route]) => route === 'channel.qr_login.begin')?.[1]

    // Abandoning the login switches the channel off again, so it stays pending instead of polling.
    const qrDialog = screen.getByRole('heading', { name: 'agent.channels.wechat.qrTitle' }).closest('[role="dialog"]')!
    await user.click(qrDialog.querySelector<HTMLElement>('[data-slot="dialog-close"]')!)
    await waitFor(() => expect(request).toHaveBeenCalledWith('channel.qr_login.cancel', attempt))
  })

  it('counts a tool switched off', async () => {
    const user = userEvent.setup()
    render(<ResultHost kind="agent" onSubmit={vi.fn().mockResolvedValue('agent-1')} />)

    await user.click(screen.getByRole('button', { name: 'fill basic' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('switch', { name: 'agent.tools.builtin.write.label' }))
    await walkToLastStep(user)
    await user.click(screen.getByRole('button', { name: CREATE }))

    await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.agent_title' })
    const [, enabled, total] = summaryValue(TOOLS_ROW)?.textContent?.match(/tools_enabled:(\d+)\/(\d+)$/) ?? []
    expect(Number(enabled)).toBe(Number(total) - 1)
  })

  it('shows saved Assistant MCP bindings rather than the manual payload placeholder', async () => {
    MockUseDataApiUtils.mockQueryData('/assistants/:id', { id: 'assistant-1', mcpServerIds: ['mcp-github'] } as never)
    const user = userEvent.setup()
    render(<ResultHost kind="assistant" onSubmit={vi.fn().mockResolvedValue('assistant-1')} />)
    await createManually(user)
    await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.assistant_title' })
    expect(summaryValue(MCP_ROW)).toHaveTextContent('GitHub')
  })

  it('does not claim a reviewed server was saved when saved bindings are empty', async () => {
    MockUseDataApiUtils.mockQueryData('/assistants/:id', { id: 'assistant-1', mcpServerIds: [] } as never)
    const user = userEvent.setup()
    render(<ResultHost kind="assistant" onSubmit={vi.fn().mockResolvedValue('assistant-1')} />)
    await createManually(user)
    await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.assistant_title' })
    expect(summaryValue(MCP_ROW)).toHaveTextContent(`${RESULT}.empty.not_added`)
    expect(summaryValue(MCP_ROW)).not.toHaveTextContent('GitHub')
  })

  it('retains the review catalog snapshot when navigating Back from Knowledge', async () => {
    const user = userEvent.setup()
    render(<ResultHost kind="assistant" onSubmit={vi.fn().mockResolvedValue('assistant-1')} />)
    await user.click(screen.getByRole('button', { name: 'fill basic' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    expect(screen.getByTestId('review-catalog')).toBeVisible()
    expect(screen.getByTestId('review-catalog')).toHaveTextContent('Reviewed server')
    await user.click(screen.getByRole('button', { name: NEXT }))
    mcpStepState.snapshotRead.mockReturnValue([])
    await user.click(screen.getByRole('button', { name: /settings\.mcp\.title$/ }))
    expect(screen.getByTestId('review-catalog')).toBeVisible()
    expect(screen.getByTestId('review-catalog')).toHaveTextContent('Reviewed server')
  })

  it('keeps the Tools step counts in the result when the local runtime disables browser control', async () => {
    const user = userEvent.setup()
    render(<ResultHost kind="agent" onSubmit={vi.fn().mockResolvedValue('local-codex')} />)

    await user.click(screen.getByRole('button', { name: 'pick local codex' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    const total = screen.getAllByRole('switch').length
    const enabled = screen.getAllByRole('switch', { checked: true }).length
    await walkToLastStep(user)
    await user.click(screen.getByRole('button', { name: CREATE }))

    await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.agent_title' })
    expect(summaryValue(TOOLS_ROW)).toHaveTextContent(`tools_enabled:${enabled}/${total}`)
  })

  it('shows bound knowledge tools when revisiting Tools and matches the saved Agent summary', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn<ComponentProps<typeof ResourceCreateWizard>['onSubmit']>().mockResolvedValue('agent-1')
    const { unmount } = render(<ResultHost kind="agent" onSubmit={onSubmit} />)
    const search = 'agent.tools.builtin.kb_search.label'
    const manage = 'agent.tools.builtin.kb_manage.label'

    await user.click(screen.getByRole('button', { name: 'fill basic' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    expect(screen.queryByRole('switch', { name: search })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: NEXT }))
    const realKnowledge = await vi.importActual<{ KnowledgeStep: typeof KnowledgeStep }>('../steps/KnowledgeStep')
    await vi.mocked(KnowledgeStep).withImplementation(realKnowledge.KnowledgeStep, async () => {
      await user.click(screen.getByRole('button', { name: NEXT }))
      await user.click(screen.getByRole('switch', { name: 'Draft base' }))
      await user.click(screen.getByRole('button', { name: /library\.config\.dialogs\.edit\.tools_tab$/ }))
    })
    expect(screen.getByRole('switch', { name: manage })).toBeChecked()
    await user.click(screen.getByRole('switch', { name: search }))
    await walkToLastStep(user)
    await user.click(screen.getByRole('button', { name: CREATE }))

    await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.agent_title' })
    const [, enabled, total] = summaryValue(TOOLS_ROW)?.textContent?.match(/tools_enabled:(\d+)\/(\d+)$/) ?? []
    expect(Number(enabled)).toBe(Number(total) - 1)
    const command = buildCreateAgentCommand(onSubmit.mock.calls[0][0])
    expect(command).toMatchObject({
      type: 'pi-durable',
      knowledgeBaseIds: ['knowledge-draft'],
      disabledTools: ['mcp__knowledge__kb_search']
    })
    unmount()

    render(
      <AgentEditDialog
        open
        onOpenChange={vi.fn()}
        resource={{
          ...command,
          localRuntime: undefined,
          id: 'agent-1',
          orderKey: 'a0',
          modelName: 'Picked model',
          createdAt: '',
          updatedAt: ''
        }}
      />
    )
    expect(
      screen.getByRole('button', {
        name: `${TOOLS_ROW}: library.config.dialogs.edit.count.enabled:${enabled}/${total}`
      })
    ).toBeInTheDocument()
  })

  it('says what an empty manual Assistant lacks in its own words', async () => {
    MockUseDataApiUtils.mockQueryData('/assistants/:id', { id: 'assistant-1', mcpServerIds: [] } as never)
    const user = userEvent.setup()
    render(<ResultHost kind="assistant" onSubmit={vi.fn().mockResolvedValue('assistant-1')} />)

    await createManually(user)

    expect(
      await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.assistant_title' })
    ).toBeVisible()
    expect(summaryValue(TOOLS_ROW)).toHaveTextContent(`${RESULT}.empty.not_enabled`)
    expect(summaryValue(MCP_ROW)).toHaveTextContent(`${RESULT}.empty.not_added`)
    expect(summaryValue(KNOWLEDGE_ROW)).toHaveTextContent(`${RESULT}.empty.not_linked`)
  })

  it('closes and runs the start action with the created ID, then reopens on a fresh entry', async () => {
    const user = userEvent.setup()
    const onStartConversation = vi.fn()
    render(
      <ResultHost
        kind="assistant"
        onSubmit={vi.fn().mockResolvedValue('assistant-1')}
        onStartConversation={onStartConversation}
      />
    )
    await createManually(user)

    await user.click(await screen.findByRole('button', { name: START }))

    expect(onStartConversation).toHaveBeenCalledExactlyOnceWith('assistant-1')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'reopen wizard' }))
    expect(screen.getByRole('heading', { name: 'library.config.dialogs.create.assistant_title' })).toBeVisible()
    expect(screen.getByRole('button', { name: MANUAL })).toBeVisible()
  })

  it('closes and opens the edit dialog for the created resource on Adjust settings', async () => {
    const user = userEvent.setup()
    const onStartConversation = vi.fn()
    render(
      <ResultHost
        kind="agent"
        onSubmit={vi.fn().mockResolvedValue('agent-1')}
        onStartConversation={onStartConversation}
      />
    )
    await createManually(user)

    await user.click(await screen.findByRole('button', { name: ADJUST }))

    expect(await screen.findByTestId('edit-host')).toHaveTextContent('agent:agent-1')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(onStartConversation).not.toHaveBeenCalled()
  })
})

describe('ResourceCreateWizard uploaded avatar', () => {
  const request = () => vi.mocked(window.api.ipcApi.request)
  const avatarImage = () => screen.queryByRole('img', { name: 'common.avatar' })

  beforeEach(() => {
    request().mockReset().mockResolvedValue({ ok: true, data: undefined })
  })

  // An Agent's image is created with it in one transaction, so no separate save can fail afterwards.
  it('creates the Agent with its uploaded image and shows it on the result page', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue('agent-1')
    render(<ResultHost kind="agent" onSubmit={onSubmit} />)

    await user.click(screen.getByRole('button', { name: 'upload avatar' }))
    await user.click(screen.getByRole('button', { name: 'fill basic' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await walkToLastStep(user)
    await user.click(screen.getByRole('button', { name: CREATE }))

    await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.agent_title' })
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ avatarImage: UPLOADED_AVATAR.data }))
    expect(request()).not.toHaveBeenCalledWith('agent.set_avatar', expect.anything())
    expect(avatarImage()).toHaveAttribute('src', UPLOADED_AVATAR.previewUrl)
  })

  it('keeps the result page with the emoji and says so when the image cannot be saved', async () => {
    request().mockRejectedValue(new Error('disk full'))
    const user = userEvent.setup()
    render(<ResultHost kind="assistant" onSubmit={vi.fn().mockResolvedValue('assistant-1')} />)

    await user.click(screen.getByRole('button', { name: 'upload avatar' }))
    await user.click(screen.getByRole('button', { name: 'fill basic' }))
    await user.click(screen.getByRole('button', { name: MANUAL }))
    await walkToLastStep(user)
    await user.click(screen.getByRole('button', { name: CREATE }))

    await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.assistant_title' })
    expect(request()).toHaveBeenCalledWith(
      'assistant.set_avatar',
      expect.objectContaining({ assistantId: 'assistant-1' })
    )
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining('library.config.dialogs.create.avatar_save_failed')
    )
    expect(avatarImage()).not.toBeInTheDocument()
    expect(screen.getByText('💬')).toBeVisible()
  })

  it('keeps an uploaded image over the emoji auto create generates', async () => {
    modelHook.defaultModel = makeModel()
    autoConfigure.installFeaturedMcpServers.mockImplementation(async (ids) => ids)
    autoConfigure.generate.mockResolvedValue({
      name: 'PR Reviewer',
      emoji: '🔍',
      description: 'Reviews pull requests',
      prompt: 'You review pull requests.',
      knowledgeBaseIds: [],
      mcpServerIds: [],
      skillIds: [],
      enableWebSearch: false
    })
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue('agent-1')
    render(<ResultHost kind="agent" onSubmit={onSubmit} />)

    await user.click(screen.getByRole('button', { name: 'upload avatar' }))
    await user.type(screen.getByRole('textbox', { name: 'draft name' }), 'PR Reviewer')
    await user.click(screen.getByRole('button', { name: 'fill model' }))
    await user.click(screen.getByRole('button', { name: AUTO }))

    await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.agent_title' })
    // The generated emoji is still stored as the fallback behind the image.
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ avatar: '🔍', avatarImage: UPLOADED_AVATAR.data }))
    expect(avatarImage()).toHaveAttribute('src', UPLOADED_AVATAR.previewUrl)
  })

  it('switches to the 7-step local flow and submits a custom local runtime agent with modelId null and shared capabilities', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue('local-custom-1')
    render(<ResultHost kind="agent" onSubmit={onSubmit} />)

    await user.click(screen.getByRole('button', { name: MANUAL }))
    await user.click(screen.getByRole('button', { name: 'pick local codex' }))

    // basic -> tools -> skills -> knowledge -> mcp -> channels -> advanced
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    expect(screen.getByTestId('capability-step')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'select skill' }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    expect(screen.getByTestId('knowledge-step')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'select knowledge base' }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: 'select MCP server' }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: 'reply in Japanese' }))
    await user.click(screen.getByRole('button', { name: CREATE }))

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'My Local Codex',
          agentType: 'local',
          modelId: null,
          localRuntime: {
            providerId: 'prov-codex',
            presetId: 'codex',
            enabled: true
          },
          skillIds: ['skill-review'],
          mcpServerIds: ['mcp-github'],
          knowledgeBaseIds: ['knowledge-draft'],
          agentSettings: expect.objectContaining({
            languageMode: 'custom',
            languageCustom: '日本語'
          })
        })
      )
    )
  })

  it('collapses to basic -> channels -> advanced when a local runtime does not support session MCP', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue('local-openclaw-1')
    render(<ResultHost kind="agent" onSubmit={onSubmit} />)

    await user.click(screen.getByRole('button', { name: MANUAL }))
    await user.click(screen.getByRole('button', { name: 'pick local openclaw' }))

    expect(screen.queryByRole('button', { name: /library\.config\.dialogs\.edit\.tools_tab$/ })).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /library\.config\.dialogs\.create\.step\.capability$/ })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: KNOWLEDGE })).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /library\.config\.agent\.section\.tools\.tab\.mcp$/ })
    ).not.toBeInTheDocument()

    // basic -> channels -> advanced
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: NEXT }))
    await user.click(screen.getByRole('button', { name: CREATE }))

    await screen.findByRole('heading', { name: 'library.config.dialogs.create.result.agent_title' })
    expect(screen.queryByText(TOOLS_ROW)).not.toBeInTheDocument()
    expect(screen.queryByText(SKILLS_ROW)).not.toBeInTheDocument()
    expect(screen.queryByText(MCP_ROW)).not.toBeInTheDocument()
    expect(screen.queryByText(KNOWLEDGE_ROW)).not.toBeInTheDocument()
  })
})

function ResultHost({
  kind,
  onSubmit,
  onStartConversation = vi.fn()
}: Pick<ComponentProps<typeof ResourceCreateWizard>, 'kind' | 'onSubmit'> & {
  onStartConversation?: (id: string) => void
}) {
  const [open, setOpen] = useState(true)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        reopen wizard
      </button>
      <ResourceCreateWizard
        kind={kind}
        open={open}
        onOpenChange={setOpen}
        onSubmit={onSubmit}
        onStartConversation={onStartConversation}
      />
    </>
  )
}

function ActivityHostWithSubmit({ onSubmit }: Pick<ComponentProps<typeof ResourceCreateWizard>, 'onSubmit'>) {
  const [open, setOpen] = useState(true)
  return (
    <ResourceCreateWizard
      kind="agent"
      open={open}
      onOpenChange={setOpen}
      onStartConversation={vi.fn()}
      onSubmit={onSubmit}
    />
  )
}
