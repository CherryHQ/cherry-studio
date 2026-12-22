import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { ArrowLeft, Check, KeyRound, Languages, LogIn } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Checkbox,
  ControlRow,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip
} from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { useMultiplePreferences, usePreference } from '@data/hooks/usePreference'
import AppLogo from '@renderer/assets/images/logo.png'
import { WindowControls } from '@renderer/components/WindowControls'
import { useAppEdition } from '@renderer/hooks/useAppEdition'
import { useCherryAccountSession } from '@renderer/hooks/useCherryAccountSession'
import { useDefaultModel, useModels } from '@renderer/hooks/useModel'
import { useProvider, useProviders } from '@renderer/hooks/useProvider'
import { appLanguageOptions, isAppLanguage } from '@renderer/i18n/languages'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import ModelSettings from '@renderer/pages/settings/ModelSettings/ModelSettings'
import { ProviderSettingsPage, useProviderModelSync } from '@renderer/pages/settings/ProviderSettings'
import { CHERRYIN_API_KEY_URL, oauthWithCherryIn } from '@renderer/services/oauth'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { isWin } from '@renderer/utils/platform'
import { isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import type { OnboardingProviderSetupStatus } from '@shared/data/preference/preferenceTypes'
import { CHERRYAI_DEFAULT_UNIQUE_MODEL_ID, isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { LoginDecision } from '@shared/ipc/schemas/app'
import type { CherryCloudStatus } from '@shared/ipc/schemas/cherryCloud'
import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'
import { defaultLanguage } from '@shared/utils/languages'
import { isNonChatModel } from '@shared/utils/model'

import { PrivacyPolicyLink } from '../privacy/PrivacyPolicyLink'

type OnboardingStep = 'welcome' | 'provider' | 'select-model'
type OnboardingCompletionStatus = Exclude<OnboardingProviderSetupStatus, 'pending'>
interface OnboardingPageProps {
  enableCherryAccountLogin?: boolean
}

function isEnrolled(decision: LoginDecision | 'loading'): decision is 'cherryin' | 'cherryai' {
  return decision === 'cherryin' || decision === 'cherryai'
}

function reportLogin(
  kind: 'exposure' | 'click' | 'authorized' | 'ready' | 'skip' | 'other_provider',
  route?: 'cherryin' | 'cherryai'
) {
  void ipcApi.request('app.login_experiment.event', { kind, route }).catch(() => undefined)
}

const CHERRYIN_OAUTH_SERVER = 'https://open.cherryin.ai'
const CHERRYIN_LOGIN_LOADING_TIMEOUT_MS = 10_000
const PESSIMISTIC_PREFERENCE_OPTIONS = { optimistic: false } as const
const isOnboardingModel = (model: Model) => !isManagedCherryProviderId(model.providerId) && !isNonChatModel(model)
const ONBOARDING_PREFERENCE_KEYS = {
  providerSetupStatus: 'app.onboarding.provider_setup.status',
  dataCollectionEnabled: 'app.privacy.data_collection.enabled',
  policyVersion: 'app.privacy.policy_version'
} as const

function OnboardingProviderSettings() {
  const router = useMemo(() => {
    const routeTree = createRootRoute({ component: () => <ProviderSettingsPage /> })
    const history = createMemoryHistory({ initialEntries: ['/'] })
    return createRouter({ routeTree, history })
  }, [])

  return <RouterProvider router={router} />
}

export default function OnboardingPage({ enableCherryAccountLogin }: OnboardingPageProps) {
  const { t } = useTranslation()
  const appEdition = useAppEdition()
  const [language, setLanguage] = usePreference('app.language')
  const [{ policyVersion }, updateOnboardingPreferences] = useMultiplePreferences(
    ONBOARDING_PREFERENCE_KEYS,
    PESSIMISTIC_PREFERENCE_OPTIONS
  )
  const { addApiKey, updateProvider } = useProvider('cherryin')
  const { syncProviderModels } = useProviderModelSync('cherryin')
  const { providers: enabledProviders, isLoading: isProvidersLoading } = useProviders({ enabled: true })
  const { models: enabledModels, isLoading: isModelsLoading } = useModels({ enabled: true })
  const { defaultModel, quickModel, translateModel } = useDefaultModel()
  const [step, setStep] = useState<OnboardingStep>('welcome')
  const [startingLogin, setStartingLogin] = useState(false)
  const [isLoggingIn, setIsLoggingIn] = useState(false)
  const [showCherryInKeySetup, setShowCherryInKeySetup] = useState(false)
  const [isCompleting, setIsCompleting] = useState(false)
  const [isUpdatingPrivacy, setIsUpdatingPrivacy] = useState(false)
  const [privacyAccepted, setPrivacyAccepted] = useState(true)
  const [showNoCloudModelsDialog, setShowNoCloudModelsDialog] = useState(false)
  const loginAttemptRef = useRef(0)
  const loginLoadingTimeoutRef = useRef<number | null>(null)
  const cloudStatusRef = useRef<CherryCloudStatus | null>(null)
  const hasRoutedCloudLoginRef = useRef(false)
  const isCnEdition = appEdition === 'cn'
  const checkExperiment = isCnEdition && enableCherryAccountLogin === undefined
  const [decision, setDecision] = useState<LoginDecision | 'loading'>(checkExperiment ? 'loading' : 'outside')
  const preview = decision === 'preview_cherryin' || decision === 'preview_cherryai'
  const enrolled = isEnrolled(decision)
  const waitingForPreview = decision === 'loading' && privacyAccepted
  const busy = startingLogin || isCompleting || isUpdatingPrivacy
  const shouldUseCherryAccountLogin =
    isCnEdition &&
    (enableCherryAccountLogin ?? (privacyAccepted && (decision === 'preview_cherryai' || decision === 'cherryai')))
  useEffect(() => {
    if (!checkExperiment) {
      setDecision('outside')
      return
    }
    let active = true
    setDecision('loading')
    void ipcApi
      .request('app.login_experiment.decide', 'prepare')
      .catch(() => 'outside' as const)
      .then((result) => {
        if (active) setDecision((current) => (current === 'loading' ? result : current))
      })
    return () => {
      active = false
    }
  }, [checkExperiment])
  const {
    status: cloudStatus,
    login: handleCherryCloudLogin,
    cancelLogin: handleCherryCloudLoginCancel,
    isCancellingLogin: isCancellingCloudLogin,
    isAuthorizing: isCloudAuthorizing
  } = useCherryAccountSession(shouldUseCherryAccountLogin)
  cloudStatusRef.current = cloudStatus
  const eligibleProviderIds = new Set(
    enabledProviders.filter((provider) => !isManagedCherryProviderId(provider.id)).map((provider) => provider.id)
  )
  const canCompleteModelSetup = [defaultModel, quickModel, translateModel].every(
    (model) => model && eligibleProviderIds.has(model.providerId) && isOnboardingModel(model)
  )
  const hasEligibleProvider = eligibleProviderIds.size > 0
  const hasEligibleModel = enabledModels.some(
    (model) => eligibleProviderIds.has(model.providerId) && isOnboardingModel(model)
  )
  const isProviderSetupLoading = isProvidersLoading || isModelsLoading
  const canContinueProviderSetup = !isProviderSetupLoading && hasEligibleProvider && hasEligibleModel
  const providerSetupHint = !isProviderSetupLoading
    ? !hasEligibleProvider
      ? t('onboarding.provider_setup.missing_provider')
      : !hasEligibleModel
        ? t('onboarding.provider_setup.missing_model')
        : null
    : null
  const resolvedLanguage = i18n.resolvedLanguage ?? i18n.language
  const displayLanguage = isAppLanguage(language)
    ? language
    : isAppLanguage(resolvedLanguage)
      ? resolvedLanguage
      : defaultLanguage
  const displayLanguageLabel = appLanguageOptions.find((option) => option.value === displayLanguage)?.label

  const updateSeededAgentModels = useCallback(async (modelId: UniqueModelId) => {
    const limit = 500
    let page = 1
    let total = 0

    do {
      const response = await dataApiService.get('/agents', { query: { limit, page } })
      const officialAgents = response.items.filter(
        (agent) =>
          isProtectedBuiltinAgentRole(agent.configuration?.builtin_role) &&
          (agent.model === null || agent.model === CHERRYAI_DEFAULT_UNIQUE_MODEL_ID)
      )
      await Promise.all(
        officialAgents.map((agent) => dataApiService.patch(`/agents/${agent.id}`, { body: { model: modelId } }))
      )
      total = response.total
      page += 1
    } while ((page - 1) * limit < total)
  }, [])

  const updateSeededResourceModels = useCallback(
    async (model: Model) => {
      const assistantUpdate = dataApiService
        .get('/assistants', { query: { limit: 2 } })
        .then(async ({ items, total }) => {
          const assistant = total === 1 ? items[0] : undefined
          if (assistant?.modelId === CHERRYAI_DEFAULT_UNIQUE_MODEL_ID) {
            await dataApiService.patch(`/assistants/${assistant.id}`, { body: { modelId: model.id } })
          }
        })

      await Promise.all([assistantUpdate, updateSeededAgentModels(model.id)])
    },
    [updateSeededAgentModels]
  )

  const handleLanguageChange = (value: string) => {
    if (!isAppLanguage(value)) return

    void i18n.changeLanguage(value)
    void setLanguage(value)
  }

  // Only report the route that was actually shown, after saving the choice and confirming enrollment.
  const persistPrivacyChoice = useCallback(
    async (background?: 'skip' | 'other_provider'): Promise<LoginDecision | null> => {
      // Acting before a preview was shown fixes this page to the default route.
      const shown = decision === 'loading' ? 'outside' : decision
      if (decision === 'loading') setDecision('outside')
      if (!preview && privacyAccepted && policyVersion === LATEST_PRIVACY_POLICY_VERSION) return shown
      setIsUpdatingPrivacy(true)
      try {
        await updateOnboardingPreferences(
          privacyAccepted
            ? { policyVersion: LATEST_PRIVACY_POLICY_VERSION, ...(preview && { dataCollectionEnabled: true }) }
            : { dataCollectionEnabled: false, policyVersion: '' }
        )
        if (!preview) return privacyAccepted ? shown : 'outside'
        const confirmation = ipcApi
          .request('app.login_experiment.decide', privacyAccepted ? 'accept' : 'decline')
          .catch(() => 'outside' as const)
          .then((confirmed) => {
            setDecision(confirmed)
            if (isEnrolled(confirmed)) {
              reportLogin('exposure', decision === 'preview_cherryai' ? 'cherryai' : 'cherryin')
              if (background) reportLogin(background)
            }
            return confirmed
          })
        // Only sign-in needs a live route. The saved privacy choice is sufficient to leave the page.
        if (background) {
          setDecision('outside')
          void confirmation
          return 'outside'
        }
        return await confirmation
      } catch {
        toast.error(t('onboarding.privacy.update_failed'))
        return null
      } finally {
        setIsUpdatingPrivacy(false)
      }
    },
    [decision, policyVersion, preview, privacyAccepted, t, updateOnboardingPreferences]
  )

  const updatePrivacyAcceptance = useCallback(
    async (accepted: boolean) => {
      setPrivacyAccepted(accepted)
      if (accepted) {
        return
      }

      setIsUpdatingPrivacy(true)
      try {
        await updateOnboardingPreferences({ dataCollectionEnabled: false, policyVersion: '' })
        if (enrolled) setDecision('outside')
      } catch {
        setPrivacyAccepted(true)
        toast.error(t('onboarding.privacy.update_failed'))
      } finally {
        setIsUpdatingPrivacy(false)
      }
    },
    [enrolled, t, updateOnboardingPreferences]
  )

  const complete = useCallback(
    async (status: OnboardingCompletionStatus) => {
      setIsCompleting(true)
      try {
        const confirmed = await persistPrivacyChoice(status === 'skipped' ? 'skip' : undefined)
        if (!confirmed) return
        if (status === 'skipped' && isEnrolled(confirmed)) reportLogin('skip')
        if (status === 'completed' && defaultModel) {
          await updateSeededResourceModels(defaultModel)
        }
        await updateOnboardingPreferences({ providerSetupStatus: status })
      } catch {
        toast.error(t('onboarding.toast.complete_failed'))
      } finally {
        setIsCompleting(false)
      }
    },
    [defaultModel, persistPrivacyChoice, t, updateOnboardingPreferences, updateSeededResourceModels]
  )

  const completeWithCloudAgentModel = useCallback(
    async (modelId: UniqueModelId, expectedStatus: CherryCloudStatus) => {
      setIsCompleting(true)
      try {
        if (!(await persistPrivacyChoice()) || expectedStatus.scopeId !== cloudStatusRef.current?.scopeId) return
        await updateSeededAgentModels(modelId)
        if (expectedStatus.scopeId !== cloudStatusRef.current?.scopeId) return
        await updateOnboardingPreferences({ providerSetupStatus: 'skipped' })
      } catch {
        if (expectedStatus.scopeId === cloudStatusRef.current?.scopeId) {
          toast.error(t('onboarding.toast.complete_failed'))
        }
      } finally {
        setIsCompleting(false)
      }
    },
    [persistPrivacyChoice, t, updateOnboardingPreferences, updateSeededAgentModels]
  )

  const openProviderSetupAfterCloudModelUnavailable = () => {
    setShowNoCloudModelsDialog(false)
    setStep('provider')
  }

  useEffect(() => {
    if (preview || !shouldUseCherryAccountLogin || cloudStatus?.phase !== 'signed-in') {
      hasRoutedCloudLoginRef.current = false
      setShowNoCloudModelsDialog(false)
      return
    }
    if (isProviderSetupLoading || hasRoutedCloudLoginRef.current) return

    hasRoutedCloudLoginRef.current = true
    if (enrolled) reportLogin('authorized', 'cherryai')
    const expectedStatus = cloudStatus
    void ipcApi
      .request('cherry_cloud.models.sync')
      .then(({ availableModelIds, quotaExhaustedModelIds }) => {
        if (expectedStatus.scopeId !== cloudStatusRef.current?.scopeId) return

        const exhaustedModelIds = new Set(quotaExhaustedModelIds)
        const agentModelId = availableModelIds.agent.find((modelId) => !exhaustedModelIds.has(modelId))
        if (agentModelId) {
          if (enrolled) reportLogin('ready', 'cherryai')
          void completeWithCloudAgentModel(agentModelId, expectedStatus)
        } else {
          setShowNoCloudModelsDialog(true)
        }
      })
      .catch(() => {
        if (expectedStatus.scopeId === cloudStatusRef.current?.scopeId) {
          setStep(canContinueProviderSetup ? 'select-model' : 'provider')
        }
      })
  }, [
    canContinueProviderSetup,
    cloudStatus,
    enrolled,
    completeWithCloudAgentModel,
    isProviderSetupLoading,
    shouldUseCherryAccountLogin,
    preview
  ])

  const openOtherProvider = async () => {
    const confirmed = await persistPrivacyChoice('other_provider')
    if (!confirmed) return
    if (isEnrolled(confirmed)) reportLogin('other_provider')
    setStep('provider')
  }

  useEffect(
    () => () => {
      if (loginLoadingTimeoutRef.current !== null) {
        window.clearTimeout(loginLoadingTimeoutRef.current)
      }
    },
    []
  )

  const handleCherryInLogin = useCallback(
    async (trackLogin: boolean) => {
      const attemptId = ++loginAttemptRef.current

      if (loginLoadingTimeoutRef.current !== null) {
        window.clearTimeout(loginLoadingTimeoutRef.current)
      }

      setIsLoggingIn(true)
      loginLoadingTimeoutRef.current = window.setTimeout(() => {
        if (loginAttemptRef.current === attemptId) {
          loginLoadingTimeoutRef.current = null
          setIsLoggingIn(false)
        }
      }, CHERRYIN_LOGIN_LOADING_TIMEOUT_MS)

      try {
        const apiKeys = await oauthWithCherryIn(
          async (apiKeys) => {
            if (loginAttemptRef.current !== attemptId) return

            const keys = apiKeys
              .split(',')
              .map((key) => key.trim())
              .filter(Boolean)

            await Promise.all(keys.map((key) => addApiKey(key, 'OAuth')))
            await updateProvider({ isEnabled: true })
          },
          { oauthServer: CHERRYIN_OAUTH_SERVER }
        )
        if (loginAttemptRef.current !== attemptId) return
        setShowCherryInKeySetup(!apiKeys)
        if (!apiKeys) return

        if (trackLogin) reportLogin('authorized', 'cherryin')
        const cherryInModels = await syncProviderModels()
        if (loginAttemptRef.current !== attemptId) return

        if (!cherryInModels.some((model) => model.isEnabled)) {
          toast.error(t('onboarding.provider_setup.missing_model'))
          setStep('provider')
          return
        }
        if (trackLogin) reportLogin('ready', 'cherryin')
        toast.success(t('onboarding.toast.connected'))
        setStep('select-model')
      } catch {
        if (loginAttemptRef.current === attemptId) {
          toast.error(t('settings.provider.oauth.error'))
        }
      } finally {
        if (loginAttemptRef.current === attemptId) {
          if (loginLoadingTimeoutRef.current !== null) {
            window.clearTimeout(loginLoadingTimeoutRef.current)
            loginLoadingTimeoutRef.current = null
          }
          setIsLoggingIn(false)
        }
      }
    },
    [addApiKey, syncProviderModels, t, updateProvider]
  )

  const startLogin = async () => {
    if (busy || waitingForPreview) return
    setStartingLogin(true)
    let trackLogin = false
    try {
      const confirmed = await persistPrivacyChoice()
      if (!confirmed) return
      trackLogin = isEnrolled(confirmed)
      if (trackLogin) reportLogin('click', shouldUseCherryAccountLogin ? 'cherryai' : 'cherryin')
      // A stale hint or rollback must not launch a different provider than the one clicked.
      if (shouldUseCherryAccountLogin && checkExperiment) {
        if (confirmed !== 'cherryai') return
        // A preview was just confirmed by the live decision. Recheck only a previously saved choice.
        const latest = preview
          ? confirmed
          : await ipcApi.request('app.login_experiment.decide', 'check').catch(() => 'outside' as const)
        if (latest !== 'cherryai') {
          setDecision(latest)
          return
        }
      }
    } finally {
      setStartingLogin(false)
    }
    await (shouldUseCherryAccountLogin ? handleCherryCloudLogin() : handleCherryInLogin(trackLogin))
  }

  const isPrimaryLoginPending = startingLogin || (shouldUseCherryAccountLogin ? isCloudAuthorizing : isLoggingIn)
  const primaryLoginLabel = shouldUseCherryAccountLogin
    ? !preview && cloudStatus?.phase === 'signed-in'
      ? t('settings.provider.cherry_cloud.logged_in')
      : isCloudAuthorizing
        ? t('settings.provider.cherry_cloud.signing_in')
        : t('onboarding.welcome.login_cherry_cloud')
    : t('onboarding.welcome.login_cherryin')

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-sidebar text-foreground">
      <div
        className="drag flex h-[var(--app-top-chrome-height)] shrink-0 items-stretch justify-end"
        style={isWin ? { minHeight: 'env(titlebar-area-height, 0px)' } : undefined}>
        <div className="nodrag mr-2 flex items-center gap-1">
          <div data-onboarding-language-select="" className="nodrag">
            <Select value={displayLanguage} onValueChange={handleLanguageChange}>
              <SelectTrigger
                aria-label={t('common.language')}
                variant="ghost"
                size="sm"
                className="nodrag h-7 w-auto gap-1.5 border-0 px-2 text-xs text-muted-foreground shadow-none hover:bg-accent/50 hover:text-foreground focus-visible:bg-accent/50 focus-visible:text-foreground aria-expanded:border-transparent aria-expanded:ring-0 [&_svg]:size-3.5 [&_svg]:opacity-60">
                <Languages className="size-3.5" />
                <SelectValue>{displayLanguageLabel}</SelectValue>
              </SelectTrigger>
              <SelectContent align="end">
                {appLanguageOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    <span aria-hidden="true">{option.flag}</span>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="nodrag text-muted-foreground hover:text-foreground"
            onClick={() => void complete('skipped')}
            disabled={busy}>
            {t('onboarding.skip')}
          </Button>
        </div>
        <WindowControls />
      </div>

      <div className="flex min-h-0 flex-1 px-2 pb-2">
        <section className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-[12px] border-[0.5px] border-border bg-background">
          <div className="relative min-h-0 flex-1 overflow-hidden">
            {step === 'welcome' && (
              <div className="flex h-full w-full items-center justify-center px-6 pb-20">
                <div className="flex w-full max-w-[420px] flex-col items-center">
                  <img src={AppLogo} alt="Cherry Studio" className="size-16 rounded-xl" />
                  <div className="mt-5 flex flex-col gap-2 text-center">
                    <h1 className="m-0 text-2xl font-semibold text-foreground">{t('onboarding.welcome.title')}</h1>
                    <p className="m-0 text-sm text-muted-foreground">{t('onboarding.welcome.subtitle')}</p>
                  </div>
                  <div className="mt-8 flex w-full flex-col gap-3">
                    {waitingForPreview ? (
                      <div aria-hidden="true" className="h-11 w-full rounded-xl bg-muted motion-safe:animate-pulse" />
                    ) : (
                      <Button
                        type="button"
                        size="lg"
                        className="h-11 w-full rounded-xl"
                        aria-busy={isPrimaryLoginPending}
                        loading={isPrimaryLoginPending}
                        disabled={
                          busy || (shouldUseCherryAccountLogin && !preview && cloudStatus?.phase === 'signed-in')
                        }
                        onClick={() => void startLogin()}>
                        {!isPrimaryLoginPending && <LogIn size={16} />}
                        {primaryLoginLabel}
                      </Button>
                    )}
                    {!shouldUseCherryAccountLogin && showCherryInKeySetup ? (
                      <div className="flex flex-col items-center gap-2 text-center">
                        <p className="text-sm text-muted-foreground">
                          {t('settings.provider.oauth.cherryIn.missing_keys')}
                        </p>
                        <Button variant="link" onClick={() => void openExternalWebsite(CHERRYIN_API_KEY_URL)}>
                          {t('settings.provider.get_api_key')}
                        </Button>
                      </div>
                    ) : null}
                    {shouldUseCherryAccountLogin && cloudStatus?.phase === 'authorizing' ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="lg"
                        className="h-11 w-full rounded-xl"
                        loading={isCancellingCloudLogin}
                        onClick={() => void handleCherryCloudLoginCancel()}>
                        {t('common.cancel')}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="outline"
                      size="lg"
                      className="h-11 w-full rounded-xl"
                      disabled={busy}
                      onClick={() => void openOtherProvider()}>
                      <KeyRound size={16} />
                      {t('onboarding.welcome.other_provider')}
                    </Button>
                  </div>
                  <p className="mt-4 mb-0 text-center text-xs text-muted-foreground">
                    {t('onboarding.welcome.setup_hint')}
                  </p>
                </div>
              </div>
            )}

            {step === 'provider' && (
              <div className="flex h-full min-h-0 w-full flex-col">
                <OnboardingHeader
                  title={t('onboarding.provider_setup.title')}
                  onBack={() => setStep('welcome')}
                  padded
                />
                <div className="min-h-0 flex-1 border-y border-border">
                  <OnboardingProviderSettings />
                </div>
                <div className="flex shrink-0 justify-end gap-2 px-5 py-3">
                  <Button type="button" variant="outline" onClick={() => setStep('welcome')}>
                    {t('common.back')}
                  </Button>
                  <Tooltip
                    content={providerSetupHint}
                    placement="top"
                    classNames={{
                      content:
                        'dark:bg-neutral-100 dark:text-neutral-900 dark:[&_svg]:fill-neutral-100! dark:[&_svg]:stroke-neutral-100!'
                    }}>
                    <Button
                      type="button"
                      aria-disabled={!canContinueProviderSetup}
                      className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                      onClick={() => canContinueProviderSetup && setStep('select-model')}>
                      {t('onboarding.provider_setup.next')}
                    </Button>
                  </Tooltip>
                </div>
              </div>
            )}

            {step === 'select-model' && (
              <div className="flex h-full min-h-0 w-full flex-col">
                <OnboardingHeader
                  title={t('onboarding.select_model.title')}
                  onBack={() => setStep('provider')}
                  padded
                />
                <ScrollArea
                  contentProps={{ className: 'flex justify-center px-6 py-8' }}
                  className="min-h-0 flex-1 border-t border-border">
                  <div className="my-auto w-full max-w-[440px]">
                    <div className="w-full">
                      <ModelSettings
                        autoFillEmptyModels
                        onDefaultModelSelected={updateSeededResourceModels}
                        showSettingsButton={false}
                        showDescription={false}
                        showDividers={false}
                        showPaintingModel={false}
                        modelFilter={isOnboardingModel}
                        compact
                        className="mt-4 min-h-0 w-full flex-none overflow-visible"
                      />
                      <div className="mt-5 flex flex-col items-center gap-3">
                        <Button
                          type="button"
                          size="lg"
                          className="w-full"
                          loading={isCompleting}
                          disabled={!canCompleteModelSetup || isUpdatingPrivacy}
                          onClick={() => void complete('completed')}>
                          <Check size={16} />
                          {t('onboarding.select_model.start')}
                        </Button>
                        <p className="m-0 text-center text-xs text-muted-foreground">
                          {t('onboarding.select_model.change_later')}
                        </p>
                      </div>
                    </div>
                  </div>
                </ScrollArea>
              </div>
            )}
          </div>

          {step === 'welcome' && (
            <div className="nodrag flex shrink-0 justify-center px-6 py-3">
              <ControlRow
                as="div"
                className="max-w-full text-center text-xs leading-relaxed text-muted-foreground"
                control={
                  <Checkbox
                    id="onboarding-privacy-policy"
                    size="sm"
                    checked={privacyAccepted}
                    disabled={busy}
                    aria-label={t('onboarding.privacy.accept_policy')}
                    onCheckedChange={(checked) => void updatePrivacyAcceptance(checked === true)}
                  />
                }>
                <div>
                  <span>{t('onboarding.privacy.notice')}</span>
                  <PrivacyPolicyLink className="ml-1 min-h-0 p-0 align-baseline text-xs text-link">
                    {t('onboarding.privacy.policy')}
                  </PrivacyPolicyLink>
                  <span>{t('onboarding.privacy.period')}</span>
                </div>
              </ControlRow>
            </div>
          )}
        </section>
      </div>

      <Dialog
        open={showNoCloudModelsDialog}
        onOpenChange={(open) => !open && openProviderSetupAfterCloudModelUnavailable()}>
        <DialogContent size="sm" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{t('models.no_matches')}</DialogTitle>
            <DialogDescription>{t('onboarding.cloud.no_available_models')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button onClick={openProviderSetupAfterCloudModelUnavailable}>{t('common.confirm')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

interface OnboardingHeaderProps {
  title: string
  onBack: () => void
  padded?: boolean
}

function OnboardingHeader({ title, onBack, padded = false }: OnboardingHeaderProps) {
  return (
    <div className={padded ? 'flex shrink-0 items-center gap-3 px-5 py-4' : 'flex shrink-0 items-center gap-3 py-4'}>
      <Button type="button" variant="outline" size="icon-sm" className="shrink-0" onClick={onBack} aria-label={title}>
        <ArrowLeft size={15} />
      </Button>
      <div className="flex min-w-0 flex-1 items-center">
        <h2 className="m-0 truncate text-base font-semibold text-foreground">{title}</h2>
      </div>
    </div>
  )
}
