import assert from 'node:assert/strict'
import type { ExtensionConfig } from '../../src/llm-chat.bkext/app/config'
import {
  decodeSettingsTransportPatch,
  encodeSettingsTransportSnapshot
} from '../../src/llm-chat.bkext/app/settings-controller'
import {
  applyUserSettingsPatch,
  createEffectiveConfig,
  readUserSettingsSnapshot,
  registerConfigDefaults,
  USER_SETTING_KEYS
} from '../../src/llm-chat.bkext/app/user-settings'
import { test } from './test-harness'

const BASE_CONFIG: ExtensionConfig = {
  server: {
    protocol: 'http',
    host: '127.0.0.1',
    port: 3033
  },
  pollingIntervalMs: 200,
  anthropicPromptCaching: true,
  requestDefaults: {
    model: 'claude-haiku-4-5',
    maxTokens: 4096
  },
  defaultSystemMessage: 'Config system message\nSecond line',
  models: [
    { name: 'claude-haiku-4-5', provider: 'anthropic' },
    { name: 'claude-sonnet-4-5', provider: 'anthropic' }
  ],
  ui: {
    showErrorsInOutline: true,
    markerColors: {
      user: '#2F6FDB'
    }
  }
}

class FakeDefaultsStore {
  private registered = new Map<string, unknown>()
  private explicit = new Map<string, unknown>()

  get(key: string): any {
    if (this.explicit.has(key)) return this.explicit.get(key)
    return this.registered.get(key)
  }

  set(key: string, value: any): void {
    this.explicit.set(key, value)
  }

  delete(key: string): void {
    this.explicit.delete(key)
  }

  registerDefaults(defaults: Record<string, any>): void {
    for (const [key, value] of Object.entries(defaults)) {
      this.registered.set(key, value)
    }
  }
}

test('effective config overlays valid Bike defaults and preserves proxy config', () => {
  const defaults = new FakeDefaultsStore()
  defaults.set(USER_SETTING_KEYS.defaultModel, 'claude-sonnet-4-5')
  defaults.set(USER_SETTING_KEYS.maxTokens, 1024)
  defaults.set(USER_SETTING_KEYS.defaultSystemMessage, 'User system message')
  defaults.set(USER_SETTING_KEYS.showErrorsInOutline, false)

  const effective = createEffectiveConfig(BASE_CONFIG, defaults)

  assert.equal(effective.requestDefaults.model, 'claude-sonnet-4-5')
  assert.equal(effective.requestDefaults.maxTokens, 1024)
  assert.equal(effective.defaultSystemMessage, 'User system message')
  assert.equal(effective.ui.showErrorsInOutline, false)
  assert.deepEqual(effective.server, BASE_CONFIG.server)
  assert.equal(effective.pollingIntervalMs, BASE_CONFIG.pollingIntervalMs)
  assert.equal(effective.anthropicPromptCaching, true)
  assert.deepEqual(effective.models, BASE_CONFIG.models)
  assert.deepEqual(effective.ui.markerColors, BASE_CONFIG.ui.markerColors)
})

test('invalid Bike defaults fall back to config.json values', () => {
  const defaults = new FakeDefaultsStore()
  defaults.set(USER_SETTING_KEYS.defaultModel, 'not-a-configured-model')
  defaults.set(USER_SETTING_KEYS.maxTokens, -1)
  defaults.set(USER_SETTING_KEYS.defaultSystemMessage, '')
  defaults.set(USER_SETTING_KEYS.showErrorsInOutline, 'false')

  const effective = createEffectiveConfig(BASE_CONFIG, defaults)

  assert.equal(effective.requestDefaults.model, BASE_CONFIG.requestDefaults.model)
  assert.equal(effective.requestDefaults.maxTokens, BASE_CONFIG.requestDefaults.maxTokens)
  assert.equal(effective.defaultSystemMessage, BASE_CONFIG.defaultSystemMessage)
  assert.equal(effective.ui.showErrorsInOutline, BASE_CONFIG.ui.showErrorsInOutline)
})

test('cleared settings read back from registered config defaults', () => {
  const defaults = new FakeDefaultsStore()
  registerConfigDefaults(defaults as any, BASE_CONFIG)

  applyUserSettingsPatch(defaults, BASE_CONFIG, {
    defaultModel: 'claude-sonnet-4-5',
    maxTokens: 2048,
    defaultSystemMessage: 'Override',
    showErrorsInOutline: false
  })
  applyUserSettingsPatch(defaults, BASE_CONFIG, {
    defaultModel: null,
    maxTokens: null,
    defaultSystemMessage: null,
    showErrorsInOutline: null
  })

  const snapshot = readUserSettingsSnapshot(BASE_CONFIG, defaults)
  assert.deepEqual(snapshot.values, {
    defaultModel: BASE_CONFIG.requestDefaults.model,
    maxTokens: BASE_CONFIG.requestDefaults.maxTokens,
    defaultSystemMessage: BASE_CONFIG.defaultSystemMessage,
    showErrorsInOutline: BASE_CONFIG.ui.showErrorsInOutline
  })
  assert.deepEqual(snapshot.modelOptions, ['claude-haiku-4-5', 'claude-sonnet-4-5'])
})

test('system message defaults are stored without raw newlines and decoded on read', () => {
  const defaults = new FakeDefaultsStore()
  registerConfigDefaults(defaults as any, BASE_CONFIG)

  const storedDefault = defaults.get(USER_SETTING_KEYS.defaultSystemMessage)
  assert.equal(typeof storedDefault, 'string')
  assert.equal((storedDefault as string).includes('\n'), false)

  assert.equal(
    createEffectiveConfig(BASE_CONFIG, defaults).defaultSystemMessage,
    BASE_CONFIG.defaultSystemMessage
  )

  applyUserSettingsPatch(defaults, BASE_CONFIG, {
    defaultSystemMessage: 'User line one\nUser line two'
  })

  const storedOverride = defaults.get(USER_SETTING_KEYS.defaultSystemMessage)
  assert.equal(typeof storedOverride, 'string')
  assert.equal((storedOverride as string).includes('\n'), false)
  assert.equal(
    createEffectiveConfig(BASE_CONFIG, defaults).defaultSystemMessage,
    'User line one\nUser line two'
  )
})

test('settings transport snapshots and patches avoid raw newlines', () => {
  const snapshot = readUserSettingsSnapshot(BASE_CONFIG)
  const encoded = encodeSettingsTransportSnapshot(snapshot)

  assert.equal(encoded.values.defaultSystemMessage.includes('\n'), false)
  assert.equal(JSON.parse(encoded.values.defaultSystemMessage), BASE_CONFIG.defaultSystemMessage)

  const decoded = decodeSettingsTransportPatch({
    defaultSystemMessage: JSON.stringify('Updated line one\nUpdated line two')
  })
  assert.equal(decoded.defaultSystemMessage, 'Updated line one\nUpdated line two')
})
