import { zodResolver } from '@hookform/resolvers/zod'
import { ImportIcon } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import * as z from 'zod'

import {
  Alert,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Dropzone,
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  Label
} from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { useInvalidateCache } from '@data/hooks/useDataApi'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { LazyCodeEditor } from '@renderer/components/LazyCodeEditor'
import { usePluginInstallPreview } from '@renderer/hooks/usePluginInstallPreview'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { safeValidateMcpConfig } from '@renderer/types/mcp'
import { formatZodError } from '@renderer/utils/error'
import { parseJSON } from '@renderer/utils/json'
import { toCreateMcpServerDto } from '@renderer/utils/mcpServerDraft'
import { objectKeys } from '@renderer/utils/object'
import type { CreateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { PluginInstallPreview } from '@shared/ipc/schemas/plugin'

const logger = loggerService.withContext('AddMcpServerModal')

interface AddMcpServerModalProps {
  visible: boolean
  onClose: () => void
  onSuccess: (servers: CreateMcpServerDto[]) => Promise<McpServer[]>
  initialImportMethod?: 'json' | 'dxt' | 'mcpb'
}

interface ParsedServerData extends McpServer {
  url?: string // JSON 可能包含此欄位，而不是 baseUrl
}

// 預設的 JSON 範例內容
const initialJsonExample = `// Example JSON (stdio):
// {
//   "mcpServers": {
//     "stdio-server-example": {
//       "command": "npx",
//       "args": ["-y", "mcp-server-example"]
//     }
//   }
// }

// Example JSON (sse):
// {
//   "mcpServers": {
//     "sse-server-example": {
//       "type": "sse",
//       "url": "http://localhost:3000"
//     }
//   }
// }

// Example JSON (streamableHttp):
// {
//   "mcpServers": {
//     "streamable-http-example": {
//       "type": "streamableHttp",
//       "url": "http://localhost:3001",
//       "headers": {
//         "Content-Type": "application/json",
//         "Authorization": "Bearer your-token"
//       }
//     }
//   }
// }
`

const jsonSchema = z.object({
  serverConfig: z.string().min(1)
})
type JsonFieldType = z.infer<typeof jsonSchema>

const AddMcpServerModal: FC<AddMcpServerModalProps> = ({
  visible,
  onClose,
  onSuccess,
  initialImportMethod = 'json'
}) => {
  const { t } = useTranslation()
  const [fontSize] = usePreference('chat.message.font_size')
  const [loading, setLoading] = useState(false)
  const closeCountRef = useRef(0)
  // Unmounting ends the modal like a close, so a late upgrade preview is released instead of held by a dead hook.
  useEffect(
    () => () => {
      closeCountRef.current += 1
    },
    []
  )
  const [importMethod, setImportMethod] = useState<'json' | 'dxt' | 'mcpb'>(initialImportMethod)

  const [packageFile, setPackageFile] = useState<File | null>(null)
  const [packageError, setPackageError] = useState<string | null>(null)
  const {
    preview: packagePreview,
    load: loadPackagePreview,
    discard: discardPackagePreview,
    consume: consumePackagePreview
  } = usePluginInstallPreview()
  const pendingUpgradePreview = packagePreview?.isUpgrade ? packagePreview : null
  const invalidateCache = useInvalidateCache()

  // A failed connect stays enabled on purpose: the server card only surfaces the runtime error for
  // active servers, so disabling it again would hide why the import did not work.
  const activateImportedServer = async (server: McpServer) => {
    await dataApiService.patch(`/mcp-servers/${server.id}`, { body: { isActive: true } })
    await invalidateCache('/mcp-servers').catch((error) =>
      logger.warn('Failed to refresh MCP server list after import', error as Error)
    )
    await ipcApi.request('mcp.server.refresh_tools', { serverId: server.id })
  }

  const form = useForm<JsonFieldType>({
    resolver: zodResolver(
      z.object({
        serverConfig: z.string().min(1, t('settings.mcp.addServer.importFrom.placeholder'))
      })
    ),
    defaultValues: { serverConfig: '' }
  })

  // Update import method when initialImportMethod changes
  useEffect(() => {
    setImportMethod(initialImportMethod)
    setPackageError(null)
    discardPackagePreview()
  }, [initialImportMethod, discardPackagePreview])

  /**
   * 从JSON字符串中解析MCP服务器配置
   * @param inputValue - JSON格式的服务器配置字符串
   * @returns 包含解析后的服务器配置列表和可能的错误信息的对象
   * - serversToAdd: 解析成功时返回服务器配置列表，失败时返回null
   * - error: 解析失败时返回错误信息，成功时返回null
   */
  const getServersFromJson = (
    inputValue: string
  ): { serversToAdd: Partial<ParsedServerData>[]; error: null } | { serversToAdd: null; error: string } => {
    const trimmedInput = inputValue.trim()
    const parsedJson = parseJSON(trimmedInput)
    if (parsedJson === null) {
      logger.error('Failed to parse json.', { input: trimmedInput })
      return { serversToAdd: null, error: t('settings.mcp.addServer.importFrom.invalid') }
    }

    const { data: validConfig, error } = safeValidateMcpConfig(parsedJson)
    if (error) {
      logger.error('Failed to validate json.', { parsedJson, error })
      return { serversToAdd: null, error: formatZodError(error, t('settings.mcp.addServer.importFrom.invalid')) }
    }

    const serversToAdd = objectKeys(validConfig.mcpServers).map((key) => {
      const server = validConfig.mcpServers[key]
      return server.name ? server : { ...server, name: key }
    })

    if (serversToAdd.length === 0) {
      return { serversToAdd: null, error: t('settings.mcp.addServer.importFrom.invalid') }
    }

    return { serversToAdd, error: null }
  }

  const handleOk = async (jsonValues?: JsonFieldType) => {
    const closesAtSubmit = closeCountRef.current
    const closedSinceSubmit = () => closeCountRef.current !== closesAtSubmit
    try {
      setLoading(true)

      if (importMethod === 'dxt' || importMethod === 'mcpb') {
        const isMcpbImport = importMethod === 'mcpb'

        if (pendingUpgradePreview) {
          // Proceed directly to confirmation with the pending preview
        } else if (!packageFile) {
          toast.error(
            t(
              isMcpbImport
                ? 'settings.mcp.addServer.importFrom.noMcpbFile'
                : 'settings.mcp.addServer.importFrom.noDxtFile'
            )
          )
          setLoading(false)
          return
        }

        const finalizePackageInstall = async (preview: PluginInstallPreview) => {
          let installed
          try {
            installed = await ipcApi.request('plugin.install.confirm', { previewId: preview.previewId })
          } catch (confirmError) {
            await ipcApi.request('plugin.install.cancel', { previewId: preview.previewId }).catch(() => {})
            if (!closedSinceSubmit()) discardPackagePreview()
            throw confirmError
          }

          await invalidateCache('/mcp-servers').catch((cacheError) =>
            logger.warn('Failed to refresh MCP server list after plugin package install', cacheError as Error)
          )
          if (installed.skills.length > 0) {
            await invalidateCache('/skills').catch((cacheError) =>
              logger.warn('Failed to refresh skills list after plugin package install', cacheError as Error)
            )
          }

          toast.success(t('settings.plugins.installSuccess', { name: installed.display.displayName }))
          if (closedSinceSubmit()) return
          form.reset({ serverConfig: '' })
          setPackageFile(null)
          discardPackagePreview()
          setPackageError(null)
          onClose()
        }

        // Process package file via the unified plugin pipeline
        try {
          setPackageError(null)
          if (pendingUpgradePreview) {
            consumePackagePreview()
            await finalizePackageInstall(pendingUpgradePreview)
            return
          }
          if (!packageFile) return

          const preview = await ipcApi.request('plugin.install.preview_archive', {
            buffer: await packageFile.arrayBuffer(),
            fileName: packageFile.name
          })
          if (preview.isUpgrade) {
            // An upgrade still needs a second confirmation, which a closed modal can no longer ask for.
            if (closedSinceSubmit()) {
              void ipcApi.request('plugin.install.cancel', { previewId: preview.previewId }).catch(() => {})
              toast.warning(
                t('settings.mcp.addServer.importFrom.upgradeNotApplied', {
                  name: preview.display.displayName,
                  version: preview.version
                })
              )
              return
            }
            await loadPackagePreview(async () => preview)
            return
          }

          await finalizePackageInstall(preview)
        } catch (error) {
          logger.error(`${isMcpbImport ? 'MCPB' : 'DXT'} processing error:`, error as Error)
          if (!closedSinceSubmit()) setPackageError(error instanceof Error ? error.message : null)
          toast.error(
            t(
              isMcpbImport
                ? 'settings.mcp.addServer.importFrom.mcpbProcessFailed'
                : 'settings.mcp.addServer.importFrom.dxtProcessFailed'
            )
          )
          return
        }
      } else {
        // Original JSON import logic
        const inputValue = (jsonValues?.serverConfig ?? form.getValues('serverConfig')).trim()

        const { serversToAdd, error } = getServersFromJson(inputValue)

        if (error !== null) {
          form.setError('serverConfig', { type: 'manual', message: error })
          setLoading(false)
          return
        }

        // 如果成功解析並通過所有檢查，立即加入伺服器（非啟用狀態）並關閉對話框
        const installTimestamp = Date.now()
        const serverDtos = serversToAdd.map((serverToAdd) =>
          toCreateMcpServerDto({
            ...serverToAdd,
            name: serverToAdd.name || t('settings.mcp.newServer'),
            baseUrl: serverToAdd.baseUrl ?? serverToAdd.url ?? '',
            isActive: false, // 初始狀態為非啟用
            installSource: 'manual' as const,
            isTrusted: true,
            installedAt: installTimestamp,
            trustedAt: installTimestamp
          })
        )

        const createdServers = await onSuccess(serverDtos)
        form.reset({ serverConfig: '' })
        onClose()

        // 在背景非同步檢查伺服器可用性並更新狀態
        for (const createdServer of createdServers) {
          activateImportedServer(createdServer).catch((connError: any) => {
            logger.error(`Failed to start imported server ${createdServer.name}:`, connError)
            toast.error(createdServer.name + t('settings.mcp.addServer.importFrom.connectionFailed'))
          })
        }
      }
    } finally {
      if (!closedSinceSubmit()) setLoading(false)
    }
  }

  const handleClose = () => {
    closeCountRef.current += 1
    setLoading(false)
    discardPackagePreview()
    setPackageError(null)
    form.reset({ serverConfig: '' })
    setPackageFile(null)
    setImportMethod(initialImportMethod)
    onClose()
  }

  const handleBackFromUpgradePreview = () => {
    discardPackagePreview()
    setPackageError(null)
  }

  return (
    <Dialog open={visible} onOpenChange={(next) => !next && handleClose()}>
      <DialogContent closeOnOverlayClick={false} className="sm:max-w-150">
        <DialogHeader>
          <DialogTitle>
            {importMethod === 'mcpb'
              ? t('settings.mcp.addServer.importFrom.mcpb')
              : importMethod === 'dxt'
                ? t('settings.mcp.addServer.importFrom.dxt')
                : t('settings.mcp.addServer.importFrom.json')}
          </DialogTitle>
        </DialogHeader>
        {importMethod === 'json' ? (
          <Form {...form}>
            <form
              onSubmit={form.handleSubmit((values) => handleOk(values))}
              className="flex flex-col gap-4"
              id="add-mcp-server-form">
              <FormField
                control={form.control}
                name="serverConfig"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('settings.mcp.addServer.importFrom.tooltip')}</FormLabel>
                    <FormControl>
                      <LazyCodeEditor
                        fontSize={fontSize - 1}
                        value={field.value}
                        placeholder={initialJsonExample}
                        language="json"
                        onChange={(newContent) => field.onChange(newContent)}
                        height="60vh"
                        expanded={false}
                        wrapped
                        options={{
                          lint: true,
                          lineNumbers: true,
                          foldGutter: true,
                          highlightActiveLine: true,
                          keymap: true
                        }}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </form>
          </Form>
        ) : pendingUpgradePreview ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="truncate text-sm font-semibold text-foreground">
                {pendingUpgradePreview.display.displayName}
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">v{pendingUpgradePreview.version}</span>
              <Badge
                variant="secondary"
                className="border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground">
                {t('settings.plugins.upgradeBadge', {
                  version: pendingUpgradePreview.existingVersion ?? '0.0.0'
                })}
              </Badge>
            </div>
            <Alert
              type="warning"
              showIcon
              description={t('settings.mcp.addServer.importFrom.upgradeConfirmDescription', {
                name: pendingUpgradePreview.display.displayName,
                pluginId: pendingUpgradePreview.pluginId,
                existingVersion: pendingUpgradePreview.existingVersion ?? '0.0.0',
                version: pendingUpgradePreview.version
              })}
            />
            {packageError && <Alert type="error" showIcon description={packageError} />}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <Label>
              {t(
                importMethod === 'mcpb'
                  ? 'settings.mcp.addServer.importFrom.mcpbFile'
                  : 'settings.mcp.addServer.importFrom.dxtFile'
              )}
            </Label>
            <Dropzone
              accept={{ 'application/octet-stream': [importMethod === 'mcpb' ? '.mcpb' : '.dxt'] }}
              maxFiles={1}
              src={packageFile ? [packageFile] : undefined}
              onDrop={(files) => {
                discardPackagePreview()
                setPackageError(null)
                setPackageFile(files[0] ?? null)
              }}>
              <div className="flex flex-col items-center gap-1 text-sm">
                <ImportIcon className="size-5 text-muted-foreground" />
                <span>
                  {packageFile?.name ??
                    t(
                      importMethod === 'mcpb'
                        ? 'settings.mcp.addServer.importFrom.selectMcpbFile'
                        : 'settings.mcp.addServer.importFrom.selectDxtFile'
                    )}
                </span>
              </div>
            </Dropzone>
            <p className="text-sm text-muted-foreground">
              {t(
                importMethod === 'mcpb'
                  ? 'settings.mcp.addServer.importFrom.mcpbHelp'
                  : 'settings.mcp.addServer.importFrom.dxtHelp'
              )}
            </p>
            {packageError && <Alert type="error" showIcon description={packageError} />}
          </div>
        )}
        <DialogFooter>
          {pendingUpgradePreview && (
            <Button variant="ghost" className="mr-auto" disabled={loading} onClick={handleBackFromUpgradePreview}>
              {t('common.back')}
            </Button>
          )}
          <Button variant="outline" onClick={handleClose}>
            {t('common.cancel')}
          </Button>
          {importMethod === 'json' ? (
            <Button type="submit" form="add-mcp-server-form" disabled={loading}>
              {t('common.confirm')}
            </Button>
          ) : pendingUpgradePreview ? (
            <Button onClick={() => handleOk()} disabled={loading}>
              {t('settings.plugins.confirmUpdate')}
            </Button>
          ) : (
            <Button onClick={() => handleOk()} disabled={loading || !packageFile}>
              {t('common.confirm')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default AddMcpServerModal
