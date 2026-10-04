import type { ExtensionConfig, ProviderName } from './config'
import type { ProviderApiKeyStatus } from './user-settings'

const API_KEY_PROVIDER_LABELS: Record<ApiKeyProviderName, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter'
}

type ApiKeyProviderName = Exclude<ProviderName, 'claude' | 'openai-codex'>

export function providerUsesApiKey(provider: ProviderName | undefined): provider is ApiKeyProviderName {
  return provider === 'anthropic' || provider === 'openai' || provider === 'openrouter'
}

export function readProviderApiKey(provider: ProviderName | undefined): string | undefined {
  if (!providerUsesApiKey(provider)) return undefined
  if (typeof bike === 'undefined' || !bike.keychain) return undefined

  try {
    const value = bike.keychain.get(apiKeyStorageKey(provider))
    return normalizeApiKey(value)
  } catch (error) {
    console.warn(`LLM Chat: Failed to read ${provider} API key from Bike Keychain`, error)
    return undefined
  }
}

export function readProviderApiKeyStatuses(config: ExtensionConfig): ProviderApiKeyStatus[] {
  return configuredApiKeyProviders(config).map(provider => ({
    provider,
    label: API_KEY_PROVIDER_LABELS[provider],
    configured: Boolean(readProviderApiKey(provider))
  }))
}

export function writeProviderApiKey(provider: ProviderName, value: string | null): boolean {
  if (!providerUsesApiKey(provider)) return false
  if (typeof bike === 'undefined' || !bike.keychain) return false

  const key = normalizeApiKey(value)
  if (!key) {
    return deleteProviderApiKey(provider)
  }

  try {
    return bike.keychain.set(apiKeyStorageKey(provider), key)
  } catch (error) {
    console.warn(`LLM Chat: Failed to store ${provider} API key in Bike Keychain`, error)
    return false
  }
}

export function deleteProviderApiKey(provider: ProviderName): boolean {
  if (!providerUsesApiKey(provider)) return false
  if (typeof bike === 'undefined' || !bike.keychain) return false

  try {
    return bike.keychain.delete(apiKeyStorageKey(provider))
  } catch (error) {
    console.warn(`LLM Chat: Failed to delete ${provider} API key from Bike Keychain`, error)
    return false
  }
}

function configuredApiKeyProviders(config: ExtensionConfig): ApiKeyProviderName[] {
  const providers: ApiKeyProviderName[] = []
  for (const model of config.models) {
    if (!providerUsesApiKey(model.provider)) continue
    if (!providers.includes(model.provider)) {
      providers.push(model.provider)
    }
  }
  return providers
}

function apiKeyStorageKey(provider: ApiKeyProviderName): string {
  return `api-key:${provider}`
}

function normalizeApiKey(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined
}
