import type { JSONStore, JSONValue } from 'bike/app'
import type { ExtensionConfig, ReasoningEffort } from './config'

export type UserReasoningEffort = Exclude<ReasoningEffort, 'low'>

export const USER_SETTING_KEYS = {
  defaultModel: 'defaultModel',
  maxTokens: 'maxTokens',
  reasoningEffort: 'reasoningEffort',
  defaultSystemMessage: 'defaultSystemMessage'
} as const

export type UserSettingKey = typeof USER_SETTING_KEYS[keyof typeof USER_SETTING_KEYS]

export type UserSettingsValues = {
  defaultModel: string
  maxTokens: number
  reasoningEffort: UserReasoningEffort
  defaultSystemMessage: string
}

export type UserSettingsSnapshot = {
  values: UserSettingsValues
  modelOptions: string[]
  providerApiKeys: ProviderApiKeyStatus[]
}

export type UserSettingsPatch = Partial<{
  defaultModel: string | null
  maxTokens: number | null
  reasoningEffort: UserReasoningEffort | null
  defaultSystemMessage: string | null
}>

export type ProviderApiKeyStatus = {
  provider: string
  label: string
  configured: boolean
}

type ReadableDefaultsStore = Pick<JSONStore, 'get'>
type WritableDefaultsStore = Pick<JSONStore, 'delete' | 'set'>

const STORED_SYSTEM_MESSAGE_PREFIX = 'json:'

export function registerConfigDefaults(defaultsStore: JSONStore, config: ExtensionConfig): void {
  defaultsStore.registerDefaults({
    [USER_SETTING_KEYS.defaultModel]: config.requestDefaults.model,
    [USER_SETTING_KEYS.maxTokens]: config.requestDefaults.maxTokens,
    [USER_SETTING_KEYS.reasoningEffort]: config.requestDefaults.reasoningEffort ?? 'none',
    [USER_SETTING_KEYS.defaultSystemMessage]:
      typeof config.defaultSystemMessage === 'string'
        ? encodeStoredSystemMessage(config.defaultSystemMessage)
        : null
  })
}

export function createEffectiveConfig(
  baseConfig: ExtensionConfig,
  defaultsStore?: ReadableDefaultsStore
): ExtensionConfig {
  const values = readUserSettingsValues(baseConfig, defaultsStore)

  return {
    ...baseConfig,
    requestDefaults: {
      ...baseConfig.requestDefaults,
      model: values.defaultModel,
      maxTokens: values.maxTokens,
      reasoningEffort: values.reasoningEffort
    },
    defaultSystemMessage: values.defaultSystemMessage
  }
}

export function readUserSettingsSnapshot(
  baseConfig: ExtensionConfig,
  defaultsStore?: ReadableDefaultsStore,
  providerApiKeys: ProviderApiKeyStatus[] = []
): UserSettingsSnapshot {
  return {
    values: readUserSettingsValues(baseConfig, defaultsStore),
    modelOptions: baseConfig.models.map(model => model.name),
    providerApiKeys
  }
}

export function applyUserSettingsPatch(
  defaultsStore: WritableDefaultsStore,
  baseConfig: ExtensionConfig,
  patch: UserSettingsPatch
): void {
  if (Object.prototype.hasOwnProperty.call(patch, 'defaultModel')) {
    const value = patch.defaultModel
    if (typeof value !== 'string' || value.trim().length === 0) {
      defaultsStore.delete(USER_SETTING_KEYS.defaultModel)
    } else {
      const model = resolveConfiguredModel(value, baseConfig)
      if (model) {
        defaultsStore.set(USER_SETTING_KEYS.defaultModel, model)
      }
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'maxTokens')) {
    const value = patch.maxTokens
    if (typeof value !== 'number') {
      defaultsStore.delete(USER_SETTING_KEYS.maxTokens)
    } else {
      const maxTokens = validateMaxTokens(value)
      if (typeof maxTokens === 'number') {
        defaultsStore.set(USER_SETTING_KEYS.maxTokens, maxTokens)
      } else {
        defaultsStore.delete(USER_SETTING_KEYS.maxTokens)
      }
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'reasoningEffort')) {
    const value = patch.reasoningEffort
    if (isUserReasoningEffort(value)) {
      defaultsStore.set(USER_SETTING_KEYS.reasoningEffort, value)
    } else {
      defaultsStore.delete(USER_SETTING_KEYS.reasoningEffort)
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'defaultSystemMessage')) {
    const value = patch.defaultSystemMessage
    if (typeof value !== 'string' || value.trim().length === 0) {
      defaultsStore.delete(USER_SETTING_KEYS.defaultSystemMessage)
    } else {
      defaultsStore.set(USER_SETTING_KEYS.defaultSystemMessage, encodeStoredSystemMessage(value))
    }
  }
}

function readUserSettingsValues(
  baseConfig: ExtensionConfig,
  defaultsStore?: ReadableDefaultsStore
): UserSettingsValues {
  return {
    defaultModel:
      readDefaultModel(defaultsStore, baseConfig) ?? baseConfig.requestDefaults.model,
    maxTokens:
      readMaxTokens(defaultsStore) ?? baseConfig.requestDefaults.maxTokens,
    reasoningEffort:
      readReasoningEffort(defaultsStore) ??
      (isUserReasoningEffort(baseConfig.requestDefaults.reasoningEffort)
        ? baseConfig.requestDefaults.reasoningEffort : 'none'),
    defaultSystemMessage:
      readDefaultSystemMessage(defaultsStore) ?? baseConfig.defaultSystemMessage ?? ''
  }
}

function readDefaultModel(
  defaultsStore: ReadableDefaultsStore | undefined,
  baseConfig: ExtensionConfig
): string | undefined {
  const value = readDefaultValue(defaultsStore, USER_SETTING_KEYS.defaultModel)
  return typeof value === 'string'
    ? resolveConfiguredModel(value, baseConfig)
    : undefined
}

function readMaxTokens(defaultsStore?: ReadableDefaultsStore): number | undefined {
  const value = readDefaultValue(defaultsStore, USER_SETTING_KEYS.maxTokens)
  return validateMaxTokens(value)
}

function readReasoningEffort(defaultsStore?: ReadableDefaultsStore): UserReasoningEffort | undefined {
  const value = readDefaultValue(defaultsStore, USER_SETTING_KEYS.reasoningEffort)
  return isUserReasoningEffort(value) ? value : undefined
}

function isUserReasoningEffort(value: unknown): value is UserReasoningEffort {
  return value === 'none' || value === 'medium' || value === 'high' || value === 'xhigh'
}

function readDefaultSystemMessage(defaultsStore?: ReadableDefaultsStore): string | undefined {
  const value = readDefaultValue(defaultsStore, USER_SETTING_KEYS.defaultSystemMessage)
  if (typeof value !== 'string') return undefined

  const decoded = decodeStoredSystemMessage(value)
  return decoded.trim().length > 0 ? decoded : undefined
}

function readDefaultValue(
  defaultsStore: ReadableDefaultsStore | undefined,
  key: UserSettingKey
): JSONValue | undefined {
  if (!defaultsStore) return undefined
  try {
    return defaultsStore.get(key)
  } catch (error) {
    console.warn(`LLM Chat: Ignoring unreadable user default ${key}`, error)
    return undefined
  }
}

function resolveConfiguredModel(value: string, baseConfig: ExtensionConfig): string | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const match = baseConfig.models.find(model => model.name === trimmed)
  return match?.name
}

function validateMaxTokens(value: unknown): number | undefined {
  if (typeof value !== 'number') return undefined
  if (!Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}

function encodeStoredSystemMessage(value: string): string {
  return `${STORED_SYSTEM_MESSAGE_PREFIX}${JSON.stringify(value)}`
}

function decodeStoredSystemMessage(value: string): string {
  if (!value.startsWith(STORED_SYSTEM_MESSAGE_PREFIX)) return value

  try {
    const parsed = JSON.parse(value.slice(STORED_SYSTEM_MESSAGE_PREFIX.length))
    return typeof parsed === 'string' ? parsed : value
  } catch {
    return value
  }
}
