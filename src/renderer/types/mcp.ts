import * as z from 'zod'

import { PRESET_MCP_SERVERS } from '@shared/data/presets/mcpServers'
import { McpConfigSampleSchema } from '@shared/data/types/mcpServer'
import { isBuiltinMcpServerName, isInMemoryBuiltinMcpServerName } from '@shared/utils/mcp'

/**
 * 定义 MCP 服务器的通信类型。
 * stdio: 通过标准输入/输出与子进程通信 (最常见)。
 * sse:  通过HTTP Server-Sent Events 通信。
 *
 * 允许 inMemory 作为合法字段，需要额外校验 name 是否 builtin
 */
export const McpServerTypeSchema = z
  .string()
  .default('stdio')
  .transform((type) => {
    if (type.includes('http')) {
      return 'streamableHttp'
    } else {
      return type
    }
  })
  .pipe(z.union([z.literal('stdio'), z.literal('sse'), z.literal('streamableHttp'), z.literal('inMemory')])) // 大多数情况下默认使用 stdio

export const McpServerInstallSourceSchema = z.enum(['builtin', 'manual', 'protocol', 'unknown']).default('unknown')
export type McpServerInstallSource = z.infer<typeof McpServerInstallSourceSchema>

export const MCP_CONFIG_VALIDATION_ERRORS = {
  IN_MEMORY_NOT_BUILTIN: 'inMemoryNotBuiltin',
  IN_MEMORY_PRESET_TRANSPORT_REQUIRED: 'inMemoryPresetTransportRequired',
  IN_MEMORY_PRESET_UNSUPPORTED: 'inMemoryPresetUnsupported'
} as const

type McpConfigValidationParams =
  | { code: typeof MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_NOT_BUILTIN }
  | { code: typeof MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_PRESET_TRANSPORT_REQUIRED; transport: string }
  | { code: typeof MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_PRESET_UNSUPPORTED }

export function isMcpConfigValidationParams(params?: Record<string, unknown>): params is McpConfigValidationParams {
  return (
    params?.code === MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_NOT_BUILTIN ||
    params?.code === MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_PRESET_UNSUPPORTED ||
    (params?.code === MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_PRESET_TRANSPORT_REQUIRED &&
      typeof params.transport === 'string' &&
      params.transport.length > 0)
  )
}

/**
 * 定义单个 MCP 服务器的配置。
 * FIXME: 为了兼容性，暂时允许用户编辑任意字段，这可能会导致问题。
 * 除了类型匹配以外，目前唯一显式禁止的行为是将 type 设置为 inMemory
 */
export const McpServerConfigSchema = z
  .object({
    /**
     * 服务器内部ID
     * 可选。用于内部标识服务器的唯一标识符。
     */
    id: z.string().optional().describe('Server internal id.'),
    /**
     * 服务器名称
     * 可选。用于标识和显示服务器。
     */
    name: z.string().optional().describe('Server name for identification and display'),
    /**
     * 服务器的通信类型。
     * 可选。如果未指定，默认为 "stdio"。
     */
    type: McpServerTypeSchema.optional(),
    /**
     * 服务器描述
     * 可选。用于描述服务器的功能和用途。
     */
    description: z.string().optional().describe('Server description'),
    /**
     * 服务器的URL地址
     * 可选。用于指定服务器的访问地址。
     */
    url: z.string().optional().describe('Server URL address'),
    /**
     * url 的内部别名，优先使用 baseUrl 字段。
     * 可选。用于指定服务器的访问地址。
     */
    baseUrl: z.string().optional().describe('Server URL address'),
    /**
     * 启动服务器的命令 (如 "uvx", "npx")。
     * 可选。
     */
    command: z.string().optional().describe("The command to execute (e.g., 'uvx', 'npx')"),
    cwd: z.string().optional().describe('Working directory for the server process'),
    /**
     * registry URL
     * 可选。用于指定服务器的 registry 地址。
     */
    registryUrl: z.string().optional().describe('Registry URL for the server'),
    /**
     * 传递给命令的参数数组。
     * 通常第一个参数是脚本路径或包名。
     * 可选。
     */
    args: z.array(z.string()).optional().describe('The arguments to pass to the command'),
    /**
     * 启动时注入的环境变量对象。
     * 键为变量名，值为字符串。
     * 可选。
     */
    env: z.record(z.string(), z.string()).optional().describe('Environment variables for the server process'),
    /**
     * 请求头配置
     * 可选。用于设置请求时的自定义headers。
     */
    headers: z.record(z.string(), z.string()).optional().describe('Custom headers configuration'),
    /**
     * provider 名称
     * 可选。用于指定服务器的提供商。
     */
    provider: z.string().optional().describe('Provider name for the server'),
    /**
     * provider URL
     * 可选。用于指定服务器提供商的网站或文档地址。
     */
    providerUrl: z.string().optional().describe('URL of the provider website or documentation'),
    /**
     * logo URL
     * 可选。用于指定服务器的logo图片地址。
     */
    logoUrl: z.string().optional().describe('URL of the server logo'),
    /**
     * 服务器标签
     * 可选。用于对服务器进行分类和标记。
     */
    tags: z.array(z.string()).optional().describe('Server tags for categorization'),
    /**
     * 是否为长期运行的服务器
     * 可选。用于标识服务器是否需要持续运行。
     */
    longRunning: z.boolean().optional().describe('Whether the server is long running'),
    /**
     * 请求超时时间
     * 可选。单位为秒，默认为60秒。
     */
    timeout: z
      .preprocess((val) => {
        if (typeof val === 'string' && val.trim() !== '') {
          const parsed = Number(val)
          return isNaN(parsed) ? val : parsed
        }
        return val
      }, z.number().optional())
      .describe('Timeout in seconds for requests to this server'),
    /**
     * DXT包版本号
     * 可选。用于标识DXT包的版本。
     */
    dxtVersion: z.string().optional().describe('Version of the DXT package'),
    /**
     * DXT包解压路径
     * 可选。指定DXT包解压后的存放路径。
     */
    dxtPath: z.string().optional().describe('Path where the DXT package was extracted'),
    /**
     * 参考链接
     * 可选。服务器的文档或主页链接。
     */
    reference: z.string().optional().describe('Reference link for the server'),
    /**
     * 搜索关键字
     * 可选。用于服务器搜索的关键字。
     */
    searchKey: z.string().optional().describe('Search key for the server'),
    /**
     * 配置示例
     * 可选。服务器配置的示例。
     */
    configSample: McpConfigSampleSchema.optional().describe('Configuration sample for the server'),
    /**
     * 禁用的工具列表
     * 可选。用于指定该服务器上禁用的工具。
     */
    disabledTools: z.array(z.string()).optional().describe('List of disabled tools for this server'),
    /**
     * 禁用自动批准的工具列表
     * 可选。用于指定该服务器上禁用自动批准的工具。
     */
    disabledAutoApproveTools: z
      .array(z.string())
      .optional()
      .describe('List of tools that are disabled for auto-approval on this server'),
    /**
     * 是否应该配置
     * 可选。用于标识服务器是否需要配置。
     */
    shouldConfig: z.boolean().optional().describe('Whether the server should be configured'),
    /**
     * 是否激活
     * 可选。用于标识服务器是否处于激活状态。
     */
    isActive: z.boolean().optional().describe('Whether the server is active'),
    installSource: McpServerInstallSourceSchema.optional().describe('Where the MCP server was installed from'),
    isTrusted: z.boolean().optional().describe('Whether the MCP server has been trusted by user'),
    trustedAt: z.number().optional().describe('Timestamp when the server was trusted'),
    installedAt: z.number().optional().describe('Timestamp when the server was installed')
  })
  .strict()
  // 在这里定义额外的校验逻辑
  .superRefine((schema, ctx) => {
    if (schema.type !== 'inMemory' || !schema.name || isInMemoryBuiltinMcpServerName(schema.name)) return

    if (!isBuiltinMcpServerName(schema.name)) {
      ctx.addIssue({
        code: 'custom',
        params: { code: MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_NOT_BUILTIN },
        message: 'Server type is inMemory but this is not a builtin MCP server, which is not allowed'
      })
      return
    }

    const preset = PRESET_MCP_SERVERS.find((p) => p.name === schema.name)
    const transport =
      preset?.type === 'streamableHttp' || preset?.type === 'sse' ? `HTTP (${preset.type})` : preset?.type
    ctx.addIssue({
      code: 'custom',
      params: transport
        ? { code: MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_PRESET_TRANSPORT_REQUIRED, transport }
        : { code: MCP_CONFIG_VALIDATION_ERRORS.IN_MEMORY_PRESET_UNSUPPORTED },
      message: transport
        ? `Server type is inMemory, but this is a built-in MCP preset that only supports the ${transport} transport type`
        : 'Server type is inMemory, which is not supported by this built-in MCP preset'
    })
  })
  .transform((schema) => {
    // 显式传入的type会覆盖掉从url推断的逻辑
    if (!schema.type) {
      const url = schema.baseUrl ?? schema.url ?? null
      // NOTE: url 暗示了服务器的类型为 streamableHttp 或 sse，未来可能会扩展其他类型
      if (url !== null) {
        const type = getMcpServerType(url)
        return {
          ...schema,
          type
        } as const
      }
    }
    return schema
  })
/**
 * 将服务器别名（字符串ID）映射到其配置的对象。
 * 例如: { "my-tools": { command: "...", args: [...] }, "github": { ... } }
 */
export const McpServersMapSchema = z.record(z.string(), McpServerConfigSchema)
/**
 * 顶层配置对象Schema。
 * 表示整个MCP配置文件的结构。
 */
export const McpConfigSchema = z.object({
  /**
   * 包含一个或多个MCP服务器定义的映射。
   * 名称（键）是用户定义的别名。
   * 此字段为必需。
   */
  // 不在这里 refine 服务器数量，因为在类型定义文件中不能用 i18n 处理错误信息
  mcpServers: McpServersMapSchema.describe('Mapping of server aliases to their configurations')
})
// 数据校验用类型，McpServerType 复用于 McpServer

export type McpServerType = z.infer<typeof McpServerTypeSchema>
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>
export type McpServersMap = z.infer<typeof McpServersMapSchema>
export type McpConfig = z.infer<typeof McpConfigSchema>
/**
 * 安全地验证一个未知对象，返回结果和可能的错误。
 * @param config - 要验证的配置对象
 * @returns 包含成功/失败状态和数据的 `SafeParseResult`。
 */

export function safeValidateMcpConfig(config: unknown) {
  return McpConfigSchema.safeParse(config)
}

/**
 * 根据给定的URL判断MCP服务器的类型。
 * 如果URL以 "/mcp" 结尾，则类型为 "streamableHttp"，否则为 "sse"。
 *
 * @param url - 服务器的URL地址
 * @returns MCP服务器类型（'streamableHttp' 或 'sse'）
 */
export function getMcpServerType(url: string): McpServerType {
  return url.endsWith('/mcp') ? 'streamableHttp' : 'sse'
}
