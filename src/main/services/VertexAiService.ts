import { createHash } from 'node:crypto'

import type { GoogleAuth } from 'google-auth-library'

interface ServiceAccountCredentials {
  privateKey: string
  clientEmail: string
}

interface VertexAiAuthParams {
  projectId: string
  serviceAccount?: ServiceAccountCredentials
}

const REQUIRED_VERTEX_AI_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'

let googleAuthPromise: Promise<typeof GoogleAuth> | undefined

function loadGoogleAuth(): Promise<typeof GoogleAuth> {
  return (googleAuthPromise ??= import('google-auth-library').then(({ GoogleAuth }) => GoogleAuth))
}

interface CachedAuthClient {
  projectId: string
  keyHash: string
  auth: GoogleAuth
}

export class VertexAiService {
  private authClients: Map<string, CachedAuthClient> = new Map()

  private buildCacheKey(projectId: string, clientEmail: string): string {
    return `${projectId}\0${clientEmail}`
  }

  private hashPrivateKey(formattedPrivateKey: string): string {
    return createHash('sha256').update(formattedPrivateKey).digest('hex')
  }

  private async getOrCreateAuthClient(
    projectId: string,
    clientEmail: string,
    formattedPrivateKey: string
  ): Promise<{ cacheKey: string; auth: GoogleAuth }> {
    const cacheKey = this.buildCacheKey(projectId, clientEmail)
    const keyHash = this.hashPrivateKey(formattedPrivateKey)
    const cached = this.authClients.get(cacheKey)
    if (cached && cached.keyHash === keyHash) {
      return { cacheKey, auth: cached.auth }
    }

    const GoogleAuth = await loadGoogleAuth()
    const auth = new GoogleAuth({
      credentials: {
        private_key: formattedPrivateKey,
        client_email: clientEmail
      },
      projectId,
      scopes: [REQUIRED_VERTEX_AI_SCOPE]
    })

    this.authClients.set(cacheKey, { projectId, keyHash, auth })
    return { cacheKey, auth }
  }

  /**
   * 格式化私钥，确保它包含正确的PEM头部和尾部
   */
  private formatPrivateKey(privateKey: string): string {
    if (!privateKey || typeof privateKey !== 'string') {
      throw new Error('Private key must be a non-empty string')
    }

    // 处理JSON字符串中的转义换行符
    let key = privateKey.replace(/\\n/g, '\n')

    // 如果已经是正确格式的PEM，直接返回
    if (key.includes('-----BEGIN PRIVATE KEY-----') && key.includes('-----END PRIVATE KEY-----')) {
      return key
    }

    // 移除所有换行符和空白字符（为了重新格式化）
    key = key.replace(/\s+/g, '')

    // 移除可能存在的头部和尾部
    key = key.replace(/-----BEGIN[^-]*-----/g, '')
    key = key.replace(/-----END[^-]*-----/g, '')

    // 确保私钥不为空
    if (!key) {
      throw new Error('Private key is empty after formatting')
    }

    // 添加正确的PEM头部和尾部，并格式化为64字符一行
    const formattedKey = key.match(/.{1,64}/g)?.join('\n') || key

    return `-----BEGIN PRIVATE KEY-----\n${formattedKey}\n-----END PRIVATE KEY-----`
  }

  /**
   * 获取认证头用于 Vertex AI 请求
   */
  async getAuthHeaders(params: VertexAiAuthParams): Promise<Record<string, string>> {
    const { projectId, serviceAccount } = params

    if (!serviceAccount?.privateKey || !serviceAccount?.clientEmail) {
      throw new Error('Service account credentials are required')
    }

    let cacheKey: string
    let auth: GoogleAuth
    try {
      const formattedPrivateKey = this.formatPrivateKey(serviceAccount.privateKey)
      ;({ cacheKey, auth } = await this.getOrCreateAuthClient(
        projectId,
        serviceAccount.clientEmail,
        formattedPrivateKey
      ))
    } catch (formatError: any) {
      throw new Error(`Invalid private key format: ${formatError.message}`)
    }

    try {
      // 获取认证头
      const authHeaders = await auth.getRequestHeaders()

      // 转换为普通对象
      const headers: Record<string, string> = {}
      for (const [key, value] of Object.entries(authHeaders)) {
        if (typeof value === 'string') {
          headers[key] = value
        }
      }

      return headers
    } catch (error: any) {
      // 如果认证失败，清除缓存的客户端
      if (this.authClients.get(cacheKey)?.auth === auth) {
        this.authClients.delete(cacheKey)
      }
      throw new Error(`Failed to authenticate with service account: ${error.message}`)
    }
  }

  async getAccessToken(params: VertexAiAuthParams): Promise<string> {
    const { projectId, serviceAccount } = params

    if (!serviceAccount?.privateKey || !serviceAccount?.clientEmail) {
      throw new Error('Service account credentials are required')
    }

    const formattedPrivateKey = this.formatPrivateKey(serviceAccount.privateKey)
    const { cacheKey, auth } = await this.getOrCreateAuthClient(
      projectId,
      serviceAccount.clientEmail,
      formattedPrivateKey
    )

    try {
      const accessToken = await auth.getAccessToken()
      return accessToken || ''
    } catch (error) {
      if (this.authClients.get(cacheKey)?.auth === auth) {
        this.authClients.delete(cacheKey)
      }
      throw error
    }
  }

  /**
   * 清理指定项目的认证缓存
   */
  clearAuthCache(projectId: string, clientEmail?: string): void {
    if (clientEmail) {
      this.authClients.delete(this.buildCacheKey(projectId, clientEmail))
    } else {
      // 清理该项目的所有缓存
      for (const [key, entry] of this.authClients) {
        if (entry.projectId === projectId) {
          this.authClients.delete(key)
        }
      }
    }
  }

  /**
   * 清理所有认证缓存
   */
  clearAllAuthCache(): void {
    this.authClients.clear()
  }
}

export const vertexAiService = new VertexAiService()
