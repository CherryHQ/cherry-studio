import { FolderPlus, ShieldCheck, Trash2 } from 'lucide-react'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch } from '@cherrystudio/ui'
import {
  type AgentSandboxMount,
  type ContainerSandboxProvider,
  DEFAULT_SANDBOX_IMAGE,
  type SandboxRuntimesStatus
} from '@shared/ai/agentSandbox'

export interface AgentPodmanSandboxPanelProps {
  enabled: boolean
  provider: ContainerSandboxProvider
  image: string
  network: 'none' | 'default'
  mounts: AgentSandboxMount[]
  runtimesStatus?: SandboxRuntimesStatus
  onChange: (patch: {
    podmanSandboxEnabled?: boolean
    sandboxProvider?: ContainerSandboxProvider
    podmanImage?: string
    podmanNetwork?: 'none' | 'default'
    podmanMounts?: AgentSandboxMount[]
  }) => void
}

export function AgentPodmanSandboxPanel({
  enabled,
  provider,
  image,
  network,
  mounts,
  runtimesStatus,
  onChange
}: AgentPodmanSandboxPanelProps) {
  const { t } = useTranslation()

  const activeRuntimeStatus = runtimesStatus?.[provider]
  const activeEngineName = provider === 'docker' ? 'Docker' : 'Podman'

  const handleAddFolder = useCallback(async () => {
    const folderPath = await window.api.file.selectFolder({ properties: ['openDirectory'] })
    if (!folderPath) return
    if (mounts.some((m) => m.hostPath === folderPath)) return
    onChange({
      podmanMounts: [...mounts, { hostPath: folderPath, readOnly: false }]
    })
  }, [mounts, onChange])

  const handleRemoveMount = useCallback(
    (index: number) => {
      onChange({ podmanMounts: mounts.filter((_, i) => i !== index) })
    },
    [mounts, onChange]
  )

  const handleToggleReadOnly = useCallback(
    (index: number, readOnly: boolean) => {
      onChange({
        podmanMounts: mounts.map((mount, i) => (i === index ? { ...mount, readOnly } : mount))
      })
    },
    [mounts, onChange]
  )

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-bg-subtle/40 p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-sm font-medium text-text-primary">
            <ShieldCheck className="size-4 shrink-0 text-brand" />
            <span>{t('library.config.agent.sandbox.title')}</span>
          </div>
          <p className="mt-0.5 text-xs text-text-tertiary">{t('library.config.agent.sandbox.description')}</p>
          {activeRuntimeStatus && (
            <p className="mt-1 text-xs text-text-secondary">
              {activeRuntimeStatus.available
                ? t('library.config.agent.sandbox.engine_detected', {
                    engine: activeEngineName,
                    version: activeRuntimeStatus.version ?? provider
                  })
                : t('library.config.agent.sandbox.engine_not_detected', {
                    engine: activeEngineName
                  })}
            </p>
          )}
        </div>
        <Switch
          checked={enabled}
          onCheckedChange={(checked) => onChange({ podmanSandboxEnabled: checked })}
          aria-label={t('library.config.agent.sandbox.title')}
        />
      </div>

      {enabled && (
        <div className="flex flex-col gap-3 border-t border-border/60 pt-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-xs font-medium text-text-secondary">
                {t('library.config.agent.sandbox.provider.label')}
              </div>
              <p className="text-xs text-text-tertiary">{t('library.config.agent.sandbox.provider.hint')}</p>
            </div>
            <Select
              value={provider}
              onValueChange={(value) => onChange({ sandboxProvider: value as ContainerSandboxProvider })}>
              <SelectTrigger className="w-36" aria-label={t('library.config.agent.sandbox.provider.label')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="podman">Podman</SelectItem>
                <SelectItem value="docker">Docker</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-col gap-1">
            <label className="text-xs font-medium text-text-secondary" htmlFor="podman-sandbox-image">
              {t('library.config.agent.sandbox.image.label')}
            </label>
            <Input
              id="podman-sandbox-image"
              value={image}
              onChange={(e) => onChange({ podmanImage: e.target.value })}
              placeholder={DEFAULT_SANDBOX_IMAGE}
            />
            <p className="text-xs text-text-tertiary">{t('library.config.agent.sandbox.image.hint')}</p>
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-xs font-medium text-text-secondary">
                {t('library.config.agent.sandbox.network.label')}
              </div>
              <p className="text-xs text-text-tertiary">{t('library.config.agent.sandbox.network.hint')}</p>
            </div>
            <Switch
              checked={network === 'none'}
              onCheckedChange={(disableNetwork) => onChange({ podmanNetwork: disableNetwork ? 'none' : 'default' })}
              aria-label={t('library.config.agent.sandbox.network.label')}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-text-secondary">
                {t('library.config.agent.sandbox.mounts.label')}
              </span>
              <Button type="button" variant="outline" size="sm" onClick={() => void handleAddFolder()}>
                <FolderPlus className="size-3.5" />
                {t('library.config.agent.sandbox.mounts.add_folder')}
              </Button>
            </div>
            <p className="text-xs text-text-tertiary">{t('library.config.agent.sandbox.mounts.hint')}</p>
            {mounts.length > 0 && (
              <div className="mt-1 flex flex-col gap-1.5">
                {mounts.map((mount, index) => (
                  <div
                    key={`${mount.hostPath}-${index}`}
                    className="flex items-center justify-between gap-2 rounded-md border border-border bg-bg-base px-2.5 py-1.5 text-xs">
                    <span className="min-w-0 flex-1 truncate font-mono text-text-primary" title={mount.hostPath}>
                      {mount.hostPath}
                    </span>
                    <label className="flex shrink-0 items-center gap-1.5 text-text-secondary">
                      <Switch
                        checked={Boolean(mount.readOnly)}
                        onCheckedChange={(checked) => handleToggleReadOnly(index, checked)}
                        aria-label={t('library.config.agent.sandbox.mounts.read_only')}
                      />
                      <span>{t('library.config.agent.sandbox.mounts.read_only')}</span>
                    </label>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => handleRemoveMount(index)}
                      aria-label={t('common.delete')}>
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
