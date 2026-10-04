declare function require(path: string): any

import type { JSONStore } from 'bike/app'
import { createEffectiveConfig } from './user-settings'

export interface ModelDefinition {
  name: string
  provider: ProviderName
}

export type ProviderName =
  | 'anthropic'
  | 'claude'
  | 'openai'
  | 'openai-codex'
  | 'openrouter'
export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh'

const PROVIDER_NAMES = new Set<ProviderName>([
  'anthropic',
  'claude',
  'openai',
  'openai-codex',
  'openrouter'
])

export interface ExtensionConfig {
  server: {
    protocol: 'http' | 'https'
    host: string
    port: number
  }
  pollingIntervalMs: number
  anthropicPromptCaching?: boolean
  requestDefaults: {
    model: string
    maxTokens: number
    reasoningEffort?: ReasoningEffort
  }
  defaultSystemMessage?: string
  models: ModelDefinition[]
  ui: {
    markerColors?: {
      user?: string
      system?: string
      assistant?: string
      default?: string
    }
  }
}

type PartialConfig = Partial<ExtensionConfig> & {
  server?: Partial<ExtensionConfig['server']>
  requestDefaults?: Partial<ExtensionConfig['requestDefaults']>
  models?: ModelDefinition[]
  ui?: Partial<ExtensionConfig['ui']>
}

const rawConfig = require('../config.json') as PartialConfig
const rawManifest = require('../manifest.json') as { host_permissions?: string[] }
let cachedConfig: ExtensionConfig | null = null
let cachedError: Error | null = null

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function assertConfig(value: PartialConfig): asserts value is ExtensionConfig {
  const errors: string[] = []

  if (!value.server || typeof value.server !== 'object') {
    errors.push('Missing server configuration')
  } else {
    if (!isNonEmptyString(value.server.host)) {
      errors.push('server.host must be a non-empty string')
    }
    if (!isNonEmptyString(value.server.protocol)) {
      errors.push('server.protocol must be a non-empty string')
    } else if (value.server.protocol !== 'http' && value.server.protocol !== 'https') {
      errors.push('server.protocol must be http or https')
    }
    if (!isNumber(value.server.port)) {
      errors.push('server.port must be a number')
    }
  }

  if (!isNumber(value.pollingIntervalMs)) {
    errors.push('pollingIntervalMs must be a number')
  }

  if (
    value.anthropicPromptCaching !== undefined &&
    typeof value.anthropicPromptCaching !== 'boolean'
  ) {
    errors.push('anthropicPromptCaching must be a boolean')
  }

  if (!value.requestDefaults || typeof value.requestDefaults !== 'object') {
    errors.push('Missing requestDefaults configuration')
  } else {
    if (!isNonEmptyString(value.requestDefaults.model)) {
      errors.push('requestDefaults.model must be a non-empty string')
    }
    if (!isNumber(value.requestDefaults.maxTokens)) {
      errors.push('requestDefaults.maxTokens must be a number')
    }
    if (value.requestDefaults.reasoningEffort !== undefined &&
      !['none', 'low', 'medium', 'high', 'xhigh'].includes(value.requestDefaults.reasoningEffort)) {
      errors.push('requestDefaults.reasoningEffort is not supported')
    }
  }

  if (value.defaultSystemMessage !== undefined && !isString(value.defaultSystemMessage)) {
    errors.push('defaultSystemMessage must be a string')
  }

  if (!Array.isArray(value.models) || value.models.length === 0) {
    errors.push('models must be a non-empty array')
  } else {
    const modelNames = new Set<string>()
    value.models.forEach((model, index) => {
      if (!isNonEmptyString(model?.name)) {
        errors.push(`models[${index}].name must be a non-empty string`)
      } else if (modelNames.has(model.name)) {
        errors.push(`models[${index}].name must be unique`)
      } else {
        modelNames.add(model.name)
      }
      if (!isNonEmptyString(model?.provider)) {
        errors.push(`models[${index}].provider must be a non-empty string`)
      } else if (!PROVIDER_NAMES.has(model.provider as ProviderName)) {
        errors.push(`models[${index}].provider is not supported`)
      }
    })

    if (
      isNonEmptyString(value.requestDefaults?.model) &&
      !modelNames.has(value.requestDefaults.model)
    ) {
      errors.push('requestDefaults.model must appear in models')
    }
  }

  if (!value.ui || typeof value.ui !== 'object') {
    errors.push('Missing ui configuration')
  }

  if (errors.length > 0) {
    throw new Error(`Invalid llm-chat config.json:\n- ${errors.join('\n- ')}`)
  }
}

function isHostAllowedByManifest(server: ExtensionConfig['server']): boolean {
  const hostPermissions = rawManifest.host_permissions ?? []
  const protocol = server.protocol
  const host = server.host
  const port = server.port

  return hostPermissions.some(pattern => {
    if (!pattern.endsWith('/*')) return false
    const trimmed = pattern.slice(0, -2)
    const match = trimmed.match(/^([a-z*]+):\/\/([^/]+)$/i)
    if (!match) return false
    const [, patternProtocol, patternHost] = match
    if (patternProtocol !== '*' && patternProtocol.toLowerCase() !== protocol) {
      return false
    }
    const [patternHostname, patternPort] = patternHost.split(':')
    if (patternHostname !== '*' && patternHostname.toLowerCase() !== host.toLowerCase()) {
      return false
    }
    if (patternPort && Number(patternPort) !== port) {
      return false
    }
    return true
  })
}

export function getServerBaseUrl(): string {
  const { protocol, host, port } = getConfig().server
  const portSegment = port ? `:${port}` : ''
  return `${protocol}://${host}${portSegment}`
}

export function getChatEndpoint(): string {
  const base = getServerBaseUrl()
  return `${base}/chat`
}

export function getChunksEndpoint(sessionId: string): string {
  const base = getServerBaseUrl()
  return `${base}/chunks/${sessionId}`
}

export function getHealthEndpoint(): string {
  const base = getServerBaseUrl()
  return `${base}/health`
}

export function getConfig(): ExtensionConfig {
  return createEffectiveConfig(getBundledConfig(), getBikeDefaultsStore())
}

export function getBundledConfig(): ExtensionConfig {
  if (cachedConfig) return cachedConfig
  if (cachedError) throw cachedError

  try {
    assertConfig(rawConfig)
    const config = normalizeConfig(rawConfig as ExtensionConfig)
    if (!isHostAllowedByManifest(config.server)) {
      const target = `${config.server.protocol}://${config.server.host}:${config.server.port}`
      throw new Error(
        `llm-chat config server ${target} is not allowed by manifest host_permissions`
      )
    }
    cachedConfig = config
    return config
  } catch (error) {
    cachedError = error instanceof Error ? error : new Error(String(error))
    throw cachedError
  }
}

function normalizeConfig(config: ExtensionConfig): ExtensionConfig {
  if (config.defaultSystemMessage === undefined) return config

  return {
    ...config,
    defaultSystemMessage: decodeConfigText(config.defaultSystemMessage)
  }
}

function decodeConfigText(value: string): string {
  return value
    .replace(/\\r/g, '\r')
    .replace(/\\n/g, '\n')
}

function getBikeDefaultsStore(): Pick<JSONStore, 'get'> | undefined {
  try {
    if (typeof bike !== 'undefined') {
      return bike.defaults
    }
  } catch {
    // Test and bootstrap environments may not expose the Bike global.
  }

  const globalWithBike = globalThis as typeof globalThis & {
    bike?: { defaults?: JSONStore }
  }
  return globalWithBike.bike?.defaults
}
