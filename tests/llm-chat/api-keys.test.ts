import assert from 'node:assert/strict'
import type { ExtensionConfig } from '../../src/llm-chat.bkext/app/config'
import {
  deleteProviderApiKey,
  readProviderApiKey,
  readProviderApiKeyStatuses,
  writeProviderApiKey
} from '../../src/llm-chat.bkext/app/api-keys'
import { test } from './test-harness'

const CONFIG: ExtensionConfig = {
  server: {
    protocol: 'http',
    host: '127.0.0.1',
    port: 3033
  },
  pollingIntervalMs: 200,
  requestDefaults: {
    model: 'claude-haiku-4-5',
    maxTokens: 4096
  },
  models: [
    { name: 'claude-haiku-4-5', provider: 'anthropic' },
    { name: 'claude-sonnet-4-5', provider: 'anthropic' },
    { name: 'sonnet', provider: 'claude' },
    { name: 'gpt-5.5', provider: 'openai-codex' },
    { name: 'gpt-5.2', provider: 'openai' },
    { name: 'moonshotai/kimi-k2.6', provider: 'openrouter' }
  ],
  ui: {}
}

test('reads configured provider API key statuses from Bike Keychain', () => {
  const originalBike = (globalThis as typeof globalThis & { bike?: unknown }).bike
  const keys = new Map<string, string>([
    ['api-key:anthropic', ' sk-ant-test '],
    ['api-key:openrouter', 'sk-or-test']
  ])

  ;(globalThis as typeof globalThis & { bike?: unknown }).bike = {
    keychain: {
      keys: () => Array.from(keys.keys()),
      get: (key: string) => keys.get(key),
      set: (key: string, value: string | undefined) => {
        if (value === undefined) return false
        keys.set(key, value)
        return true
      },
      delete: (key: string) => keys.delete(key)
    }
  }

  try {
    assert.equal(readProviderApiKey('anthropic'), 'sk-ant-test')
    assert.equal(readProviderApiKey('claude'), undefined)
    assert.equal(readProviderApiKey('openai-codex'), undefined)
    assert.deepEqual(readProviderApiKeyStatuses(CONFIG), [
      { provider: 'anthropic', label: 'Anthropic', configured: true },
      { provider: 'openai', label: 'OpenAI', configured: false },
      { provider: 'openrouter', label: 'OpenRouter', configured: true }
    ])
  } finally {
    ;(globalThis as typeof globalThis & { bike?: unknown }).bike = originalBike
  }
})

test('stores and clears provider API keys through Bike Keychain', () => {
  const originalBike = (globalThis as typeof globalThis & { bike?: unknown }).bike
  const keys = new Map<string, string>()

  ;(globalThis as typeof globalThis & { bike?: unknown }).bike = {
    keychain: {
      keys: () => Array.from(keys.keys()),
      get: (key: string) => keys.get(key),
      set: (key: string, value: string | undefined) => {
        if (value === undefined) return false
        keys.set(key, value)
        return true
      },
      delete: (key: string) => keys.delete(key)
    }
  }

  try {
    assert.equal(writeProviderApiKey('openai', ' sk-test '), true)
    assert.equal(readProviderApiKey('openai'), 'sk-test')
    assert.equal(writeProviderApiKey('openai', ''), true)
    assert.equal(readProviderApiKey('openai'), undefined)
    assert.equal(writeProviderApiKey('openai', 'sk-test'), true)
    assert.equal(deleteProviderApiKey('openai'), true)
    assert.equal(readProviderApiKey('openai'), undefined)
  } finally {
    ;(globalThis as typeof globalThis & { bike?: unknown }).bike = originalBike
  }
})
